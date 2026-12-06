package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/mail"
	"net/smtp"
	"strings"
	"time"
)

const (
	resendDefaultEndpoint = "https://api.resend.com/emails"
	emailMaxResponseBytes = 8 * 1024
	emailSendTimeout      = 10 * time.Second
)

type emailMessage struct {
	To      string
	Subject string
	Text    string
	HTML    string
}

// EmailSender is the narrow boundary for transactional email delivery
// (verification and password reset). Nil disables email flows cleanly.
type EmailSender interface {
	Provider() string
	Send(ctx context.Context, msg emailMessage) error
}

func newEmailSender(cfg Config) EmailSender {
	if cfg.EmailFrom == "" {
		return nil
	}
	if cfg.ResendAPIKey != "" {
		return &resendEmailSender{
			apiKey:   cfg.ResendAPIKey,
			from:     cfg.EmailFrom,
			endpoint: resendDefaultEndpoint,
			httpClient: &http.Client{
				Timeout: emailSendTimeout,
				CheckRedirect: func(*http.Request, []*http.Request) error {
					return errors.New("resend client does not follow redirects")
				},
			},
		}
	}
	if cfg.SMTPHost != "" {
		return &smtpEmailSender{
			from:    cfg.EmailFrom,
			host:    cfg.SMTPHost,
			port:    cfg.SMTPPort,
			user:    cfg.SMTPUser,
			pass:    cfg.SMTPPass,
			tlsMode: cfg.SMTPTLS,
		}
	}
	return nil
}

func sanitizeEmailHeader(value string) string {
	return strings.NewReplacer("\r", "", "\n", "").Replace(strings.TrimSpace(value))
}

func randomMIMEBoundary() string {
	buf := make([]byte, 12)
	if _, err := rand.Read(buf); err != nil {
		return "mstash-alt-boundary"
	}
	return "mstash-" + hex.EncodeToString(buf)
}

func buildMIMEMessage(fromHeader, toAddress string, msg emailMessage) ([]byte, error) {
	from, err := mail.ParseAddress(fromHeader)
	if err != nil {
		return nil, fmt.Errorf("invalid sender email: %w", err)
	}
	to, err := mail.ParseAddress(strings.TrimSpace(toAddress))
	if err != nil {
		return nil, fmt.Errorf("invalid recipient email: %w", err)
	}
	// mail.Address.String and the Q word encoder emit RFC 2047 encoded words for
	// non-ASCII display names and subjects (an app called "Café", say).
	subject := mime.QEncoding.Encode("utf-8", sanitizeEmailHeader(msg.Subject))
	boundary := randomMIMEBoundary()

	var buf bytes.Buffer
	fmt.Fprintf(&buf, "From: %s\r\n", from.String())
	fmt.Fprintf(&buf, "To: %s\r\n", (&mail.Address{Address: to.Address}).String())
	fmt.Fprintf(&buf, "Subject: %s\r\n", subject)
	fmt.Fprintf(&buf, "Date: %s\r\n", time.Now().UTC().Format(time.RFC1123Z))
	fmt.Fprintf(&buf, "Message-ID: <%s@%s>\r\n", strings.TrimPrefix(randomMIMEBoundary(), "mstash-"), senderDomain(from.Address))
	buf.WriteString("MIME-Version: 1.0\r\n")
	fmt.Fprintf(&buf, "Content-Type: multipart/alternative; boundary=%q\r\n", boundary)
	buf.WriteString("\r\n")

	fmt.Fprintf(&buf, "--%s\r\n", boundary)
	buf.WriteString("Content-Type: text/plain; charset=UTF-8\r\n")
	buf.WriteString("Content-Transfer-Encoding: 8bit\r\n\r\n")
	buf.WriteString(normalizeCRLF(msg.Text))
	buf.WriteString("\r\n")

	if msg.HTML != "" {
		fmt.Fprintf(&buf, "--%s\r\n", boundary)
		buf.WriteString("Content-Type: text/html; charset=UTF-8\r\n")
		buf.WriteString("Content-Transfer-Encoding: 8bit\r\n\r\n")
		buf.WriteString(normalizeCRLF(msg.HTML))
		buf.WriteString("\r\n")
	}

	fmt.Fprintf(&buf, "--%s--\r\n", boundary)
	return buf.Bytes(), nil
}

func normalizeCRLF(input string) string {
	replaced := strings.ReplaceAll(input, "\r\n", "\n")
	return strings.ReplaceAll(replaced, "\n", "\r\n")
}

func senderDomain(address string) string {
	if at := strings.LastIndexByte(address, '@'); at >= 0 && at < len(address)-1 {
		return address[at+1:]
	}
	return "m-stash.local"
}

// --- Resend HTTP API adapter -----------------------------------------------

type resendEmailSender struct {
	apiKey     string
	from       string
	endpoint   string
	httpClient *http.Client
}

func (sender *resendEmailSender) Provider() string { return "resend" }

func (sender *resendEmailSender) Send(ctx context.Context, msg emailMessage) error {
	payload := struct {
		From    string   `json:"from"`
		To      []string `json:"to"`
		Subject string   `json:"subject"`
		Text    string   `json:"text"`
		HTML    string   `json:"html,omitempty"`
	}{
		From:    sender.from,
		To:      []string{strings.TrimSpace(msg.To)},
		Subject: sanitizeEmailHeader(msg.Subject),
		Text:    msg.Text,
		HTML:    msg.HTML,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	endpoint := sender.endpoint
	if endpoint == "" {
		endpoint = resendDefaultEndpoint
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+sender.apiKey)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "application/json")

	response, err := sender.httpClient.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(response.Body, emailMaxResponseBytes))
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("resend returned status %d: %s", response.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

// --- Stdlib SMTP adapter ---------------------------------------------------

type smtpEmailSender struct {
	from    string
	host    string
	port    string
	user    string
	pass    string
	tlsMode string
}

func (sender *smtpEmailSender) Provider() string { return "smtp" }

func (sender *smtpEmailSender) Send(ctx context.Context, msg emailMessage) error {
	parsedFrom, err := mail.ParseAddress(sender.from)
	if err != nil {
		return fmt.Errorf("invalid EMAIL_FROM: %w", err)
	}
	parsedTo, err := mail.ParseAddress(strings.TrimSpace(msg.To))
	if err != nil {
		return fmt.Errorf("invalid recipient email: %w", err)
	}
	rawMessage, err := buildMIMEMessage(sender.from, parsedTo.Address, msg)
	if err != nil {
		return err
	}

	port := sender.port
	if port == "" {
		port = "587"
	}
	addr := net.JoinHostPort(sender.host, port)
	tlsMode := sender.tlsMode
	if tlsMode == "" {
		tlsMode = "auto"
	}

	dialer := &net.Dialer{Timeout: emailSendTimeout}
	if deadline, ok := ctx.Deadline(); ok {
		dialer.Deadline = deadline
	}

	useImplicitTLS := tlsMode == "smtps" || (tlsMode == "auto" && port == "465")
	tlsConfig := &tls.Config{ServerName: sender.host, MinVersion: tls.VersionTLS12}

	var conn net.Conn
	if useImplicitTLS {
		conn, err = (&tls.Dialer{NetDialer: dialer, Config: tlsConfig}).DialContext(ctx, "tcp", addr)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		return err
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	} else {
		_ = conn.SetDeadline(time.Now().Add(emailSendTimeout))
	}

	client, err := smtp.NewClient(conn, sender.host)
	if err != nil {
		_ = conn.Close()
		return err
	}
	defer func() {
		_ = client.Close()
	}()

	if !useImplicitTLS && tlsMode != "none" {
		if ok, _ := client.Extension("STARTTLS"); ok {
			if err := client.StartTLS(tlsConfig); err != nil {
				return fmt.Errorf("smtp starttls failed: %w", err)
			}
		} else if tlsMode == "starttls" {
			return errors.New("smtp server does not support STARTTLS")
		}
	}

	if sender.user != "" {
		if err := client.Auth(smtp.PlainAuth("", sender.user, sender.pass, sender.host)); err != nil {
			return fmt.Errorf("smtp auth failed: %w", err)
		}
	}
	if err := client.Mail(parsedFrom.Address); err != nil {
		return err
	}
	if err := client.Rcpt(parsedTo.Address); err != nil {
		return err
	}
	writer, err := client.Data()
	if err != nil {
		return err
	}
	if _, err := writer.Write(rawMessage); err != nil {
		_ = writer.Close()
		return err
	}
	if err := writer.Close(); err != nil {
		return err
	}
	return client.Quit()
}
