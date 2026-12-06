package main

// Email verification and self-serve password reset. App users (scoped by the
// request's publishable key) and builders (the control plane) share one
// implementation, parameterized by emailScope.
//
// Invariants:
//   - Signing in never requires a verified email; verification is a signal for
//     apps to use, never a gate on existing accounts. It never lets OAuth adopt
//     a password account (whoever registered it may still hold the password).
//   - Links are built only from PUBLIC_BASE_URL, never the request's Host header.
//   - Anonymous request endpoints answer identically whether or not the account
//     exists, and deliver in the background so timing doesn't tell either.
//     Sandboxes (anonymous tenants) can't send mail at all.
//   - Tokens are single-use, purpose- and tenant-bound, stored only as SHA-256
//     hashes, and expire via a TTL index.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

const (
	emailTokenCollectionName = "_m_stash_email_tokens"

	emailActionTokenBytes = 32
	// emailPerAddressLimit caps links mailed to one address per limiter window,
	// on top of the per-IP route limit, so the endpoints can't flood an inbox.
	emailPerAddressLimit = 5
	emailDeliveryTimeout = 20 * time.Second

	verificationRequestedMessage = "If an unverified account exists for that email, a verification link has been sent."
	resetRequestedMessage        = "If an account exists for that email, a password reset link has been sent."
)

var errEmailRateLimited = errors.New("too many emails requested for this address")

// emailAction describes one kind of emailed, single-use link.
type emailAction struct {
	purpose string
	prefix  string
	ttl     time.Duration
	// page is the hosted page a default link lands on.
	page  string
	build func(appName, actionURL string) emailMessage
}

var (
	verificationAction = emailAction{
		purpose: "verify_email",
		prefix:  "ev_",
		ttl:     24 * time.Hour,
		page:    "/verify-email",
		build:   buildVerificationEmail,
	}
	passwordResetAction = emailAction{
		purpose: "reset_password",
		prefix:  "pr_",
		ttl:     time.Hour,
		page:    "/reset-password",
		build:   buildPasswordResetEmail,
	}
)

type emailActionToken struct {
	ID        bson.ObjectID `bson:"_id,omitempty"`
	TokenHash string        `bson:"tokenHash"`
	AppID     bson.ObjectID `bson:"appId"`
	UserID    bson.ObjectID `bson:"userId"`
	// Email pins the token to the address it was mailed to, so a link stops
	// working if the account's email changes before it is used.
	Email     string    `bson:"email"`
	Purpose   string    `bson:"purpose"`
	CreatedAt time.Time `bson:"createdAt"`
	ExpiresAt time.Time `bson:"expiresAt"`
}

func ensureEmailTokenIndexes(ctx context.Context, database *mongo.Database) error {
	if _, err := database.Collection(emailTokenCollectionName).Indexes().CreateMany(ctx, []mongo.IndexModel{
		{Keys: bson.D{{Key: "tokenHash", Value: 1}}, Options: options.Index().SetUnique(true)},
		{Keys: bson.D{{Key: "expiresAt", Value: 1}}, Options: options.Index().SetExpireAfterSeconds(0)},
		{Keys: bson.D{{Key: "appId", Value: 1}, {Key: "userId", Value: 1}, {Key: "purpose", Value: 1}}},
	}); err != nil {
		return fmt.Errorf("create email token indexes: %w", err)
	}
	return nil
}

// emailEnabled requires a configured canonical origin as well as a transport,
// so no code path can ever mail a link built from a request's Host header.
func (app *application) emailEnabled() bool {
	return app.emailSender != nil && app.emailBaseURL() != ""
}

func (app *application) emailBaseURL() string {
	return strings.TrimRight(strings.TrimSpace(app.config.PublicBaseURL), "/")
}

func (app *application) emailProviderName() string {
	if app.emailSender == nil {
		return ""
	}
	return app.emailSender.Provider()
}

// --- Scope -----------------------------------------------------------------

// emailScope is the tenant an email flow runs in: one app's users, or the
// control plane's builders and operators.
type emailScope struct {
	appID       bson.ObjectID
	displayName string
	// pageQuery selects this scope on the hosted pages ("app=pk_…" or "console=1").
	pageQuery string
	// record validates caller-supplied redirects; nil for the control plane,
	// whose links only ever land on this deployment's own pages.
	record *AppRecord
}

func appEmailScope(record *AppRecord) emailScope {
	name := strings.TrimSpace(record.DisplayName)
	if name == "" {
		name = "m-stash"
	}
	return emailScope{
		appID:       record.ID,
		displayName: name,
		pageQuery:   "app=" + url.QueryEscape(record.PublishableKey),
		record:      record,
	}
}

var controlPlaneEmailScope = emailScope{
	appID:       bson.NilObjectID,
	displayName: "the m-stash builder console",
	pageQuery:   "console=1",
}

func (scope emailScope) isControlPlane() bool { return scope.record == nil }

// mailUnavailable reports why this scope can't send mail right now, or "".
// Sandboxes are anonymous, so letting them mail anyone would turn the
// deployment's sender into an open relay; a claimed (live) app can.
func (app *application) mailUnavailable(scope emailScope) string {
	if !app.emailEnabled() {
		return "Email delivery is not configured on this deployment"
	}
	if scope.record != nil && scope.record.Sandbox {
		return "Email is not available for sandbox apps; keep the app to enable it"
	}
	return ""
}

// userFilter narrows a _users filter to accounts that belong to this scope.
func (scope emailScope) userFilter(filter bson.M) bson.M {
	filter["appId"] = scope.appID
	if scope.isControlPlane() {
		filter["role"] = bson.M{"$in": bson.A{builderRole, operatorRole}}
	}
	return filter
}

func (app *application) findScopedUser(ctx context.Context, scope emailScope, filter bson.M) (User, error) {
	var user User
	err := app.database.Collection("_users").FindOne(ctx, scope.userFilter(filter)).Decode(&user)
	return user, err
}

// linkTarget is where an emailed link lands: a caller-supplied redirect checked
// against the app's allowed origins (the same rule OAuth uses), or this
// deployment's hosted page for the action. Both resolve against the configured
// PUBLIC_BASE_URL, never the request's Host header.
func (app *application) linkTarget(r *http.Request, scope emailScope, action emailAction, redirect string) (string, error) {
	base := app.emailBaseURL()
	if base == "" {
		return "", errors.New("PUBLIC_BASE_URL is not configured")
	}
	redirect = strings.TrimSpace(redirect)
	if redirect == "" || scope.isControlPlane() {
		return base + action.page + "?" + scope.pageQuery, nil
	}
	return app.validateOAuthRedirect(r, scope.record, redirect)
}

func (app *application) appEmailHandler(handler func(http.ResponseWriter, *http.Request, emailScope)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		record, ok := appFromContext(r.Context())
		if !ok {
			writeError(w, http.StatusBadRequest, "Missing application context")
			return
		}
		handler(w, r, appEmailScope(record))
	}
}

func builderEmailHandler(handler func(http.ResponseWriter, *http.Request, emailScope)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		handler(w, r, controlPlaneEmailScope)
	}
}

// --- Tokens ----------------------------------------------------------------

func hashEmailActionToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// issueEmailActionToken mints a fresh token and retires any earlier one for the
// same user and purpose, so only the most recent link works.
func (app *application) issueEmailActionToken(ctx context.Context, scope emailScope, user User, action emailAction) (string, error) {
	buffer := make([]byte, emailActionTokenBytes)
	if _, err := rand.Read(buffer); err != nil {
		return "", err
	}
	token := action.prefix + base64.RawURLEncoding.EncodeToString(buffer)
	tokens := app.database.Collection(emailTokenCollectionName)
	if _, err := tokens.DeleteMany(ctx, bson.M{"appId": scope.appID, "userId": user.ID, "purpose": action.purpose}); err != nil {
		return "", err
	}
	now := time.Now().UTC()
	if _, err := tokens.InsertOne(ctx, emailActionToken{
		ID:        bson.NewObjectID(),
		TokenHash: hashEmailActionToken(token),
		AppID:     scope.appID,
		UserID:    user.ID,
		Email:     user.Email,
		Purpose:   action.purpose,
		CreatedAt: now,
		ExpiresAt: now.Add(action.ttl),
	}); err != nil {
		return "", err
	}
	return token, nil
}

// consumeEmailActionToken atomically redeems a token for this scope and purpose.
// mongo.ErrNoDocuments means unknown, already used, foreign, or expired.
func (app *application) consumeEmailActionToken(ctx context.Context, scope emailScope, action emailAction, raw string) (emailActionToken, error) {
	if !strings.HasPrefix(raw, action.prefix) {
		return emailActionToken{}, mongo.ErrNoDocuments
	}
	var token emailActionToken
	err := app.database.Collection(emailTokenCollectionName).FindOneAndDelete(ctx, bson.M{
		"tokenHash": hashEmailActionToken(raw),
		"appId":     scope.appID,
		"purpose":   action.purpose,
	}).Decode(&token)
	if err != nil {
		return emailActionToken{}, err
	}
	// The TTL reaper runs about once a minute, so expiry is enforced here too.
	if time.Now().UTC().After(token.ExpiresAt) {
		return emailActionToken{}, mongo.ErrNoDocuments
	}
	return token, nil
}

// --- Delivery --------------------------------------------------------------

// deliverableEmail reports whether an address can receive mail at all. Vibe
// sandbox owners use the reserved .invalid TLD (RFC 2606) and are never mailed.
func deliverableEmail(email string) bool {
	return email != "" && !strings.HasSuffix(email, ".invalid")
}

// sendActionEmail mails user a fresh single-use link for action. A nil error
// with nothing sent means the address is undeliverable or email is disabled.
func (app *application) sendActionEmail(ctx context.Context, sender EmailSender, scope emailScope, user User, action emailAction, target string) error {
	if sender == nil || !deliverableEmail(user.Email) {
		return nil
	}
	if app.emailLimiter != nil {
		key := scope.appID.Hex() + "\x00" + user.Email + "\x00" + action.purpose
		allowed, err := app.emailLimiter.allowWithLimit(ctx, "email-address", key, emailPerAddressLimit)
		if err != nil {
			return err
		}
		if !allowed {
			return errEmailRateLimited
		}
	}
	token, err := app.issueEmailActionToken(ctx, scope, user, action)
	if err != nil {
		return err
	}
	message := action.build(scope.displayName, appendQuery(target, "token", token))
	message.To = user.Email
	return sender.Send(ctx, message)
}

// queueActionEmail delivers in the background, detached from the request, so
// an anonymous caller can't time the response to learn whether the account
// exists and a slow provider never stalls the request. Shutdown drains it.
func (app *application) queueActionEmail(r *http.Request, scope emailScope, user User, action emailAction, target string) {
	sender := app.emailSender
	if sender == nil {
		return
	}
	base := context.WithoutCancel(r.Context())
	requestID := requestIDFromContext(r.Context())
	app.emailJobs.Add(1)
	go func() {
		defer app.emailJobs.Done()
		ctx, cancel := context.WithTimeout(base, emailDeliveryTimeout)
		defer cancel()
		if err := app.sendActionEmail(ctx, sender, scope, user, action, target); err != nil {
			app.logger.Warn("email delivery failed", "purpose", action.purpose, "provider", sender.Provider(), "request_id", requestID, "error", err)
		}
	}()
}

// queueSignupVerification mails a verification link to a brand-new password
// account. It is best-effort: delivery never affects the signup response.
func (app *application) queueSignupVerification(r *http.Request, scope emailScope, user User) {
	if app.mailUnavailable(scope) != "" || user.EmailVerified {
		return
	}
	target, err := app.linkTarget(r, scope, verificationAction, "")
	if err != nil {
		return
	}
	app.queueActionEmail(r, scope, user, verificationAction, target)
}

// waitForEmailDelivery blocks until queued emails finish or ctx ends, so a
// graceful shutdown doesn't drop links users are waiting on.
func (app *application) waitForEmailDelivery(ctx context.Context) {
	done := make(chan struct{})
	go func() {
		app.emailJobs.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// --- Handlers --------------------------------------------------------------

// handleEmailVerificationRequest mails a verification link. With {email} it is
// anonymous and answers generically; without, it resends to the signed-in
// account and reports the outcome.
func (app *application) handleEmailVerificationRequest(w http.ResponseWriter, r *http.Request, scope emailScope) {
	if !requireMethod(w, r, http.MethodPost) {
		return
	}
	if reason := app.mailUnavailable(scope); reason != "" {
		writeError(w, http.StatusServiceUnavailable, reason)
		return
	}
	var request struct {
		Email       string `json:"email"`
		RedirectURL string `json:"redirectUrl"`
	}
	if !decodeJSONBody(w, r, &request, true) {
		return
	}
	target, err := app.linkTarget(r, scope, verificationAction, request.RedirectURL)
	if err != nil {
		writeError(w, http.StatusBadRequest, "redirectUrl must be this deployment or one of the app's allowed origins")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	if email := normalizeEmail(request.Email); email != "" {
		if err := validateEmailOnly(email); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		user, err := app.findScopedUser(ctx, scope, bson.M{"email": email})
		switch {
		case err == nil && !user.EmailVerified:
			app.queueActionEmail(r, scope, user, verificationAction, target)
		case err != nil && !errors.Is(err, mongo.ErrNoDocuments):
			writeError(w, http.StatusServiceUnavailable, "Could not process verification request")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"sent": true, "message": verificationRequestedMessage})
		return
	}

	claims, _, failure := app.claimsFromRequest(r)
	if failure == errNoCredentials {
		writeError(w, http.StatusUnauthorized, "Sign in, or include the email address to verify")
		return
	}
	if failure != nil {
		writeError(w, failure.status, failure.message)
		return
	}
	if scope.isControlPlane() && (!isControlPlaneRole(claims.Role) || (claims.AppID != "" && claims.AppID != bson.NilObjectID.Hex())) {
		writeError(w, http.StatusForbidden, "Builder credentials are required")
		return
	}
	userID, err := bson.ObjectIDFromHex(claims.UID)
	if err != nil {
		writeError(w, http.StatusForbidden, "Invalid or expired token")
		return
	}
	user, err := app.findScopedUser(ctx, scope, bson.M{"_id": userID})
	if errors.Is(err, mongo.ErrNoDocuments) {
		writeError(w, http.StatusNotFound, "Account not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Could not load account")
		return
	}
	if user.EmailVerified {
		writeJSON(w, http.StatusOK, map[string]any{"sent": false, "alreadyVerified": true})
		return
	}
	if !deliverableEmail(user.Email) {
		writeError(w, http.StatusBadRequest, "This account's email address cannot receive mail")
		return
	}
	// The caller already knows their own account exists, so deliver inline and
	// report failures instead of hiding them.
	if err := app.sendActionEmail(ctx, app.emailSender, scope, user, verificationAction, target); err != nil {
		if errors.Is(err, errEmailRateLimited) {
			writeError(w, http.StatusTooManyRequests, "Too many verification emails requested. Try again later.")
			return
		}
		app.logger.Error("verification email failed", "provider", app.emailProviderName(), "request_id", requestIDFromContext(ctx), "error", err)
		writeError(w, http.StatusBadGateway, "Could not send verification email")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sent": true, "message": "Verification link sent."})
}

func (app *application) handleEmailVerificationConfirm(w http.ResponseWriter, r *http.Request, scope emailScope) {
	if !requireMethod(w, r, http.MethodPost) {
		return
	}
	var request struct {
		Token string `json:"token"`
	}
	if !decodeJSONBody(w, r, &request, false) {
		return
	}
	if strings.TrimSpace(request.Token) == "" {
		writeError(w, http.StatusBadRequest, "Verification token is required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	token, err := app.consumeEmailActionToken(ctx, scope, verificationAction, strings.TrimSpace(request.Token))
	if errors.Is(err, mongo.ErrNoDocuments) {
		writeError(w, http.StatusUnauthorized, "Verification link is invalid or has expired")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Could not verify email")
		return
	}

	now := time.Now().UTC()
	var user User
	err = app.database.Collection("_users").FindOneAndUpdate(ctx,
		scope.userFilter(bson.M{"_id": token.UserID, "email": token.Email}),
		bson.M{"$set": bson.M{"emailVerified": true, "emailVerifiedAt": now}},
		options.FindOneAndUpdate().SetReturnDocument(options.After),
	).Decode(&user)
	if errors.Is(err, mongo.ErrNoDocuments) {
		writeError(w, http.StatusUnauthorized, "Verification link is invalid or has expired")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Could not verify email")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"verified": true, "user": user})
}

// handlePasswordResetRequest mails a reset link. It always answers generically.
func (app *application) handlePasswordResetRequest(w http.ResponseWriter, r *http.Request, scope emailScope) {
	if !requireMethod(w, r, http.MethodPost) {
		return
	}
	if reason := app.mailUnavailable(scope); reason != "" {
		writeError(w, http.StatusServiceUnavailable, reason)
		return
	}
	var request struct {
		Email       string `json:"email"`
		RedirectURL string `json:"redirectUrl"`
	}
	if !decodeJSONBody(w, r, &request, false) {
		return
	}
	email := normalizeEmail(request.Email)
	if err := validateEmailOnly(email); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	target, err := app.linkTarget(r, scope, passwordResetAction, request.RedirectURL)
	if err != nil {
		writeError(w, http.StatusBadRequest, "redirectUrl must be this deployment or one of the app's allowed origins")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	user, err := app.findScopedUser(ctx, scope, bson.M{"email": email})
	switch {
	case err == nil:
		app.queueActionEmail(r, scope, user, passwordResetAction, target)
	case !errors.Is(err, mongo.ErrNoDocuments):
		writeError(w, http.StatusServiceUnavailable, "Could not process password reset")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sent": true, "message": resetRequestedMessage})
}

// handlePasswordResetConfirm sets a new password from a reset link. Proving
// control of the inbox also verifies the email. Every refresh session ends, and
// privileged bearer tokens issued before the reset stop working.
func (app *application) handlePasswordResetConfirm(w http.ResponseWriter, r *http.Request, scope emailScope) {
	if !requireMethod(w, r, http.MethodPost) {
		return
	}
	var request struct {
		Token    string `json:"token"`
		Password string `json:"password"`
	}
	if !decodeJSONBody(w, r, &request, false) {
		return
	}
	if strings.TrimSpace(request.Token) == "" {
		writeError(w, http.StatusBadRequest, "Reset token is required")
		return
	}
	// Validate before redeeming so a too-short password doesn't burn the link.
	if err := validatePasswordOnly(request.Password); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	// Redeem before hashing so forged tokens cost a lookup, not a bcrypt round.
	token, err := app.consumeEmailActionToken(ctx, scope, passwordResetAction, strings.TrimSpace(request.Token))
	if errors.Is(err, mongo.ErrNoDocuments) {
		writeError(w, http.StatusUnauthorized, "Password reset link is invalid or has expired")
		return
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Could not reset password")
		return
	}
	passwordHash, err := hashPassword(request.Password)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Error hashing password")
		return
	}

	now := time.Now().UTC()
	result, err := app.database.Collection("_users").UpdateOne(ctx,
		scope.userFilter(bson.M{"_id": token.UserID, "email": token.Email}),
		bson.M{"$set": bson.M{
			"password":             passwordHash,
			"emailVerified":        true,
			"emailVerifiedAt":      now,
			"credentialsChangedAt": now,
		}},
	)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "Could not reset password")
		return
	}
	if result.MatchedCount != 1 {
		writeError(w, http.StatusUnauthorized, "Password reset link is invalid or has expired")
		return
	}
	app.accountStates.evict(token.UserID)
	app.revokeAllUserSessions(ctx, token.UserID, now)
	writeJSON(w, http.StatusOK, map[string]any{"reset": true})
}

// --- Templates -------------------------------------------------------------

func buildVerificationEmail(appName, actionURL string) emailMessage {
	return buildActionEmail(
		"Verify your email for "+appName,
		"Confirm your email address for "+appName+".",
		"Verify email address",
		actionURL,
		"This link expires in 24 hours and works once. If you didn't create this account, you can ignore this email.",
	)
}

func buildPasswordResetEmail(appName, actionURL string) emailMessage {
	return buildActionEmail(
		"Reset your password for "+appName,
		"Someone asked to reset the password for your "+appName+" account.",
		"Choose a new password",
		actionURL,
		"This link expires in 1 hour and works once. If you didn't ask for this, you can ignore this email; your password won't change.",
	)
}

func buildActionEmail(subject, intro, buttonLabel, actionURL, footer string) emailMessage {
	text := intro + "\n\n" + buttonLabel + ":\n" + actionURL + "\n\n" + footer + "\n"
	escapedURL := html.EscapeString(actionURL)
	body := "<p>" + html.EscapeString(intro) + "</p>" +
		`<p><a href="` + escapedURL + `">` + html.EscapeString(buttonLabel) + "</a></p>" +
		"<p>Or paste this link into your browser:<br><code>" + escapedURL + "</code></p>" +
		"<p>" + html.EscapeString(footer) + "</p>"
	return emailMessage{Subject: subject, Text: text, HTML: body}
}
