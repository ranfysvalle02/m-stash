package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
)

// recordingEmailSender captures outgoing mail; setFailing simulates an outage.
type recordingEmailSender struct {
	mu       sync.Mutex
	failing  bool
	messages []emailMessage
}

func (r *recordingEmailSender) Provider() string { return "mock" }

func (r *recordingEmailSender) Send(_ context.Context, msg emailMessage) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.failing {
		return errors.New("provider unavailable")
	}
	r.messages = append(r.messages, msg)
	return nil
}

func (r *recordingEmailSender) setFailing(failing bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.failing = failing
}

func (r *recordingEmailSender) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.messages)
}

func (r *recordingEmailSender) last() (emailMessage, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.messages) == 0 {
		return emailMessage{}, false
	}
	return r.messages[len(r.messages)-1], true
}

func TestValidateEmailConfig(t *testing.T) {
	const base = "https://m-stash.example"
	cases := []struct {
		name                                    string
		from, resend, host, port, tlsMode, site string
		wantErr                                 bool
	}{
		{name: "nothing configured", port: "587", tlsMode: "auto"},
		{name: "resend without sender", resend: "re_1", port: "587", tlsMode: "auto", site: base, wantErr: true},
		{name: "smtp without sender", host: "smtp.example", port: "587", tlsMode: "auto", site: base, wantErr: true},
		{name: "links need a canonical origin", from: "noreply@example.com", resend: "re_1", port: "587", tlsMode: "auto", wantErr: true},
		{name: "relative canonical origin", from: "noreply@example.com", resend: "re_1", port: "587", tlsMode: "auto", site: "m-stash.example", wantErr: true},
		{name: "newline in sender", from: "a\r\nBcc: x@example.com", resend: "re_1", port: "587", tlsMode: "auto", site: base, wantErr: true},
		{name: "bad port", from: "noreply@example.com", host: "smtp.example", port: "smtp", tlsMode: "auto", site: base, wantErr: true},
		{name: "bad tls mode", from: "noreply@example.com", host: "smtp.example", port: "587", tlsMode: "maybe", site: base, wantErr: true},
		{name: "resend", from: "m-stash <noreply@example.com>", resend: "re_1", port: "587", tlsMode: "auto", site: base},
		{name: "smtp", from: "noreply@example.com", host: "smtp.example", port: "587", tlsMode: "starttls", site: base},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateEmailConfig(tc.from, tc.resend, tc.host, tc.port, tc.tlsMode, tc.site)
			if (err != nil) != tc.wantErr {
				t.Fatalf("err = %v, wantErr %t", err, tc.wantErr)
			}
		})
	}
}

func TestNewEmailSenderSelection(t *testing.T) {
	if got := newEmailSender(Config{}); got != nil {
		t.Fatalf("expected nil sender when unconfigured, got %T", got)
	}
	resend := newEmailSender(Config{EmailFrom: "noreply@example.com", ResendAPIKey: "re_test"})
	if resend == nil || resend.Provider() != "resend" {
		t.Fatalf("expected resend sender, got %#v", resend)
	}
	smtpSender := newEmailSender(Config{EmailFrom: "noreply@example.com", SMTPHost: "localhost", SMTPPort: "1025", SMTPTLS: "none"})
	if smtpSender == nil || smtpSender.Provider() != "smtp" {
		t.Fatalf("expected smtp sender, got %#v", smtpSender)
	}
}

func TestResendEmailSender(t *testing.T) {
	var authHeader string
	var received map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader = r.Header.Get("Authorization")
		if err := json.NewDecoder(r.Body).Decode(&received); err != nil {
			t.Fatalf("decode body: %v", err)
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"id":"email_123"}`))
	}))
	defer server.Close()

	sender := &resendEmailSender{
		apiKey:     "re_secret_key",
		from:       "m-stash <noreply@example.com>",
		endpoint:   server.URL,
		httpClient: server.Client(),
	}
	err := sender.Send(context.Background(), emailMessage{
		To:      "ada@example.com",
		Subject: "Hello\r\nInjected: bad",
		Text:    "Plain body",
		HTML:    "<p>HTML body</p>",
	})
	if err != nil {
		t.Fatalf("Send failed: %v", err)
	}
	if authHeader != "Bearer re_secret_key" {
		t.Fatalf("Authorization = %q", authHeader)
	}
	if received["subject"] != "HelloInjected: bad" {
		t.Fatalf("subject header was not sanitized: %v", received["subject"])
	}

	failServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"message":"bad"}`))
	}))
	defer failServer.Close()
	sender.endpoint = failServer.URL
	if err := sender.Send(context.Background(), emailMessage{To: "ada@example.com", Subject: "Hi", Text: "x"}); err == nil {
		t.Fatal("expected non-2xx resend response to fail")
	}
}

func TestSMTPEmailSender(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer listener.Close()

	var captured strings.Builder
	done := make(chan struct{})
	go func() {
		defer close(done)
		conn, acceptErr := listener.Accept()
		if acceptErr != nil {
			return
		}
		defer conn.Close()
		_, _ = conn.Write([]byte("220 localhost ESMTP\r\n"))
		reader := bufio.NewReader(conn)
		inData := false
		for {
			line, readErr := reader.ReadString('\n')
			if readErr != nil {
				return
			}
			if inData {
				if line == ".\r\n" {
					inData = false
					_, _ = conn.Write([]byte("250 OK\r\n"))
					continue
				}
				captured.WriteString(line)
				continue
			}
			upper := strings.ToUpper(strings.TrimSpace(line))
			switch {
			case strings.HasPrefix(upper, "EHLO"), strings.HasPrefix(upper, "HELO"):
				_, _ = conn.Write([]byte("250-localhost\r\n250 OK\r\n"))
			case strings.HasPrefix(upper, "MAIL FROM:"), strings.HasPrefix(upper, "RCPT TO:"):
				_, _ = conn.Write([]byte("250 OK\r\n"))
			case upper == "DATA":
				inData = true
				_, _ = conn.Write([]byte("354 Start mail input\r\n"))
			case upper == "QUIT":
				_, _ = conn.Write([]byte("221 Bye\r\n"))
				return
			default:
				_, _ = conn.Write([]byte("250 OK\r\n"))
			}
		}
	}()

	host, port, _ := net.SplitHostPort(listener.Addr().String())
	sender := &smtpEmailSender{
		from:    "m-stash <noreply@example.com>",
		host:    host,
		port:    port,
		tlsMode: "none",
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := sender.Send(ctx, emailMessage{
		To:      "ada@example.com",
		Subject: "Verify\r\nBcc: evil@example.com",
		Text:    "Verify token link",
		HTML:    "<p>Verify token link</p>",
	}); err != nil {
		t.Fatalf("SMTP Send failed: %v", err)
	}
	<-done

	body := captured.String()
	if !strings.Contains(body, "Subject: VerifyBcc: evil@example.com\r\n") {
		t.Fatalf("expected sanitized Subject line, got:\n%s", body)
	}
	if !strings.Contains(body, "Content-Type: text/plain") || !strings.Contains(body, "Content-Type: text/html") {
		t.Fatalf("expected multipart plain+html body, got:\n%s", body)
	}
}

func TestSMTPEmailSenderRequiresStartTLSWhenConfigured(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer listener.Close()

	go func() {
		conn, acceptErr := listener.Accept()
		if acceptErr != nil {
			return
		}
		defer conn.Close()
		_, _ = conn.Write([]byte("220 localhost ESMTP\r\n"))
		reader := bufio.NewReader(conn)
		for {
			line, readErr := reader.ReadString('\n')
			if readErr != nil {
				return
			}
			upper := strings.ToUpper(strings.TrimSpace(line))
			if strings.HasPrefix(upper, "EHLO") {
				_, _ = conn.Write([]byte("250-localhost\r\n250 OK\r\n"))
			} else if upper == "QUIT" {
				_, _ = conn.Write([]byte("221 Bye\r\n"))
				return
			}
		}
	}()

	host, port, _ := net.SplitHostPort(listener.Addr().String())
	sender := &smtpEmailSender{
		from:    "noreply@example.com",
		host:    host,
		port:    port,
		tlsMode: "starttls",
	}
	err = sender.Send(context.Background(), emailMessage{To: "ada@example.com", Subject: "Hi", Text: "x"})
	if err == nil || !strings.Contains(err.Error(), "STARTTLS") {
		t.Fatalf("expected STARTTLS error when server lacks extension, got: %v", err)
	}
}

func TestLinkTarget(t *testing.T) {
	app := oauthTestApp()
	req := httptest.NewRequest(http.MethodPost, "https://m-stash.example/v1/auth/password-reset/request", nil)
	scope := appEmailScope(&AppRecord{ID: bson.NewObjectID(), PublishableKey: "pk_abc", AllowedOrigins: []string{"https://myapp.example"}})

	if got, err := app.linkTarget(req, scope, passwordResetAction, ""); err != nil || got != "https://m-stash.example/reset-password?app=pk_abc" {
		t.Fatalf("default target = %q, %v", got, err)
	}
	if got, err := app.linkTarget(req, scope, verificationAction, "https://myapp.example/verify"); err != nil || got != "https://myapp.example/verify" {
		t.Fatalf("allowed-origin target = %q, %v", got, err)
	}
	if _, err := app.linkTarget(req, scope, passwordResetAction, "https://evil.example/steal"); !errors.Is(err, errOAuthRedirectBlocked) {
		t.Fatalf("foreign redirect must be refused, got %v", err)
	}
	// The control plane only ever links to this deployment's own console pages.
	if got, _ := app.linkTarget(req, controlPlaneEmailScope, passwordResetAction, "https://evil.example/steal"); got != "https://m-stash.example/reset-password?console=1" {
		t.Fatalf("control-plane target = %q", got)
	}
}

func TestBuildMIMEMessageEncodesHeaders(t *testing.T) {
	raw, err := buildMIMEMessage("Café Team <noreply@example.com>", "ada@example.com", emailMessage{
		Subject: "Verify your email for Café\r\nBcc: evil@example.com",
		Text:    "body",
	})
	if err != nil {
		t.Fatal(err)
	}
	headers, _, _ := strings.Cut(string(raw), "\r\n\r\n")
	if strings.Contains(headers, "Café") {
		t.Fatalf("non-ASCII header text must be RFC 2047 encoded:\n%s", headers)
	}
	if strings.Contains(headers, "\r\nBcc:") {
		t.Fatalf("subject newline injected a header:\n%s", headers)
	}
	for _, want := range []string{"Subject: =?utf-8?q?", "From: =?utf-8?q?", "Message-ID: <", "@example.com>\r\n"} {
		if !strings.Contains(headers, want) {
			t.Fatalf("missing %q in headers:\n%s", want, headers)
		}
	}
}

func TestEmailDisabledServiceManifestAnd503(t *testing.T) {
	app := oauthTestApp()
	handler := app.Handler(nil)

	manifestReq := httptest.NewRequest(http.MethodGet, "/.well-known/m-stash.json", nil)
	manifestRec := httptest.NewRecorder()
	handler.ServeHTTP(manifestRec, manifestReq)
	if manifestRec.Code != http.StatusOK {
		t.Fatalf("manifest status = %d", manifestRec.Code)
	}
	var manifest struct {
		Capabilities struct {
			Email struct {
				Enabled bool `json:"enabled"`
			} `json:"email"`
		} `json:"capabilities"`
	}
	if err := json.NewDecoder(manifestRec.Body).Decode(&manifest); err != nil {
		t.Fatalf("decode manifest: %v", err)
	}
	if manifest.Capabilities.Email.Enabled {
		t.Fatal("expected capabilities.email.enabled to be false when unconfigured")
	}

	for _, path := range []string{
		"/v1/builder/auth/verify-email/request",
		"/v1/builder/auth/password-reset/request",
	} {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"email":"ada@example.com"}`))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s status = %d, want 503", path, rec.Code)
		}
	}

	app.emailSender = &recordingEmailSender{}
	manifestRec = httptest.NewRecorder()
	handler.ServeHTTP(manifestRec, httptest.NewRequest(http.MethodGet, "/.well-known/m-stash.json", nil))
	_ = json.NewDecoder(manifestRec.Body).Decode(&manifest)
	if !manifest.Capabilities.Email.Enabled {
		t.Fatal("expected capabilities.email.enabled to be true when emailSender is configured")
	}
}
