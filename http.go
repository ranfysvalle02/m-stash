package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
)

const maxPayloadBytes = 1024 * 1024

func (app *application) securityHeadersMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self'; form-action 'self' https://codepen.io; frame-ancestors 'none'; frame-src 'self'; img-src 'self' data: https:; object-src 'none'; script-src 'self'; style-src 'self'")
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
		w.Header().Set("Permissions-Policy", "camera=(), geolocation=(), microphone=()")
		w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		if app.requestUsesHTTPS(r) {
			w.Header().Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
		}
		next.ServeHTTP(w, r)
	})
}

func (app *application) requestUsesHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	if !app.config.TrustProxy {
		return false
	}
	forwardedProtocol, _, _ := strings.Cut(r.Header.Get("X-Forwarded-Proto"), ",")
	return strings.EqualFold(strings.TrimSpace(forwardedProtocol), "https")
}

func (app *application) corsMiddleware(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		allowed := false
		allowedOrigins := app.config.AllowedOrigins
		record, appResolved := appFromContext(r.Context())
		if appResolved {
			allowedOrigins = app.appBrowserOrigins(record)
		}

		w.Header().Add("Vary", "Origin")
		if origin != "" {
			// A browser's preflight omits the app-key header. The actual request
			// resolves the tenant and must still satisfy its origin policy.
			appPreflight, _ := r.Context().Value(appPreflightContextKey).(bool)
			if appPreflight && r.Header.Get("Access-Control-Request-Method") != "" && requestedHeader(r.Header.Get("Access-Control-Request-Headers"), appKeyHeader) {
				allowed = true
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Access-Control-Allow-Credentials", "true")
			} else {
				for _, allowedOrigin := range allowedOrigins {
					if allowedOrigin == "*" || allowedOrigin == origin {
						allowed = true
						w.Header().Set("Access-Control-Allow-Origin", origin)
						if allowedOrigin != "*" {
							w.Header().Set("Access-Control-Allow-Credentials", "true")
						}
						break
					}
				}
				if !allowed && app.firstPartyOriginAllowed(r, origin) {
					allowed = true
					w.Header().Set("Access-Control-Allow-Origin", origin)
				}
			}
		} else {
			w.Header().Set("Access-Control-Allow-Origin", "*")
		}

		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-CSRF-Token, "+appKeyHeader)

		if r.Method == http.MethodOptions {
			w.Header().Add("Vary", "Access-Control-Request-Method")
			w.Header().Add("Vary", "Access-Control-Request-Headers")
			if !allowed && origin != "" {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		if appResolved && origin != "" && !allowed {
			// Let the rejected page read why (no credentials), instead of an opaque
			// "Failed to fetch". Nothing past this middleware runs.
			w.Header().Set("Access-Control-Allow-Origin", origin)
			writeError(w, http.StatusForbidden, "Origin "+origin+" is not allowed for this application. Add it under Allowed browser origins in the m-stash console.")
			return
		}
		next(w, r)
	}
}

// appBrowserOrigins is the browser-origin policy for an app's API routes.
// Listing origins locks the app to exactly those. An app that hasn't listed
// any is open to every origin, so a new app works from localhost, CodePen, or
// any host the moment it is created; that wildcard never grants credentials
// (no cross-site cookies), so callers present a bearer token and the server
// still scopes every record to it. The deployment's own ALLOWED_ORIGINS are
// listed first so its first-party front ends keep credentialed cookie sessions.
func (app *application) appBrowserOrigins(record *AppRecord) []string {
	if len(record.AllowedOrigins) > 0 {
		return record.AllowedOrigins
	}
	origins := make([]string, 0, len(app.config.AllowedOrigins)+1)
	for _, origin := range app.config.AllowedOrigins {
		if origin != "*" {
			origins = append(origins, origin)
		}
	}
	return append(origins, "*")
}

// firstPartyOriginContextKey marks routes that accept this deployment's own
// origin even when an app restricts its browser origins.
const firstPartyOriginContextKey contextKey = "first-party-origin"

// allowFirstPartyOrigin lets this deployment's hosted pages call an app-scoped
// route regardless of the app's allowed origins. Only the email routes use it:
// their default links land on hosted /verify-email and /reset-password pages,
// which act on a single-use token, never on the browser's session.
func (app *application) allowFirstPartyOrigin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		next(w, r.WithContext(context.WithValue(r.Context(), firstPartyOriginContextKey, true)))
	}
}

func (app *application) firstPartyOriginAllowed(r *http.Request, origin string) bool {
	firstParty, _ := r.Context().Value(firstPartyOriginContextKey).(bool)
	return firstParty && strings.EqualFold(origin, app.publicBaseURL(r))
}

func requestedHeader(headers, name string) bool {
	for _, header := range strings.Split(headers, ",") {
		if strings.EqualFold(strings.TrimSpace(header), name) {
			return true
		}
	}
	return false
}

func (app *application) originAllowed(origin string) bool {
	if origin == "" {
		return true
	}
	for _, allowedOrigin := range app.config.AllowedOrigins {
		if allowedOrigin == "*" || allowedOrigin == origin {
			return true
		}
	}
	return false
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(payload); err != nil {
		log.Printf("Failed to write JSON response: %v", err)
	}
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func requireMethod(w http.ResponseWriter, r *http.Request, method string) bool {
	if r.Method != method {
		writeError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return false
	}
	return true
}

func decodeJSONBody(w http.ResponseWriter, r *http.Request, destination any, allowEmptyBody bool) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxPayloadBytes)
	err := json.NewDecoder(r.Body).Decode(destination)
	if err == nil {
		return true
	}
	if allowEmptyBody && errors.Is(err, io.EOF) {
		return true
	}

	var maxBytesError *http.MaxBytesError
	if errors.As(err, &maxBytesError) {
		writeError(w, http.StatusRequestEntityTooLarge, "Request body exceeds maximum limit (1MB)")
		return false
	}
	writeError(w, http.StatusBadRequest, "Malformed JSON request body: "+err.Error())
	return false
}
