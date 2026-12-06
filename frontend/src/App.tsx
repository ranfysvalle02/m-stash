import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type Ref,
} from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  ChevronRight,
  Clock,
  Code2,
  Compass,
  Copy,
  Database,
  Download,
  GraduationCap,
  KeyRound,
  ExternalLink,
  FilePenLine,
  Globe2,
  Link2,
  LoaderCircle,
  LogIn,
  LogOut,
  Menu,
  PenLine,
  Plus,
  Save,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import {
  BrowserRouter,
  Link,
  Navigate,
  NavLink,
  Outlet,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useOutletContext,
  useParams,
  useSearchParams,
} from "react-router-dom";
import {
  APIError,
  api,
  normalizeSameOriginUrl,
  toSameOriginPath,
  type AppLimits,
  type BuilderApp,
  type BuilderAppInput,
  type BuilderAppMongoStatus,
  type BuilderAppUsage,
  type BuilderMe,
  type Namespace,
  type NamespaceIdentityInput,
  type PublicNamespace,
  type PublicResource,
  type PublicResourcePreview,
  type ResourceInput,
  type ResourcePreview,
  type ServiceCapabilities,
  type Tutorial,
  type TutorialMeta,
  type UserClaims,
  type UserIdentity,
  type VibeOwner,
  type VibeResult,
  type VibeRecipeMeta,
  type VibeSection,
  type VibeShare,
  type VibeSnippet,
  type VibeSpec,
} from "./api";
import { ApiLoopRunner } from "./runner/ApiLoopRunner";
import { TryItLiveSection } from "./runner/TryItLiveSection";
import {
  adoptClaimFragment,
  claimStorageKey,
  keepAnywhereLink,
  keepPath,
  loadClaimToken,
  saveClaimToken,
} from "./runner/claimStorage";
import { ToastProvider } from "./console/Toast";
import { useToast } from "./console/toastContext";
import { consoleAuthMode, onceByKey, takeOAuthReturn, type ConsoleAuthMode } from "./console/oauthReturn";
import { AiPromptPanel } from "./console/AiPromptPanel";
import { EmbedQuickstart, ScriptTagCopy } from "./console/EmbedQuickstart";
import { AppInspector } from "./console/AppInspector";
import { ConfirmButton } from "./console/ConfirmButton";
import { PersonaBar, Wiretap } from "./vibe/PersonaWiretap";
import {
  useVibePreviewBridge,
  type VibeApiEvent,
} from "./vibe/previewBridge";
import "./App.css";
import "./vibe/vibe.css";
// Last on purpose: the polish layer refines the base styles above.
import "./polish/polish.css";
import StashersCounter from "./stats/StashersCounter";
import { usableSandboxOwner } from "./vibe/ownerLogin";

type SessionState =
  | { kind: "loading" }
  | { kind: "anonymous" }
  | { kind: "authenticated"; claims: UserClaims };

const SessionContext = createContext<SessionState>({ kind: "loading" });

const emptyResource: ResourceInput = {
  slug: "",
  title: "",
  summary: "",
  content: "",
  visibility: "private",
};

const usernamePattern = /^[a-z0-9](?:[a-z0-9]|[-_](?=[a-z0-9])){2,31}$/;

function normalizeUsername(value: string) {
  return value.trim().toLowerCase();
}

// Derive a URL-safe slug from free text so users never have to think about slugs.
function slugify(value: string) {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

function usernameValidationMessage(value: string) {
  if (value.length < 3 || value.length > 32) {
    return "Use 3-32 characters.";
  }
  if (!/^[a-z0-9]/.test(value) || !/[a-z0-9]$/.test(value)) {
    return "Start and end with a lowercase letter or number.";
  }
  if (/[-_]{2}|[-_][-_]/.test(value)) {
    return "Use one hyphen or underscore between name parts.";
  }
  if (!usernamePattern.test(value)) {
    return "Use lowercase letters, numbers, hyphens, or underscores only.";
  }
  return "";
}

function useBrowserSession() {
  const [session, setSession] = useState<SessionState>({ kind: "loading" });

  async function restore() {
    setSession({ kind: "loading" });
    if (!api.hasSessionHint()) {
      setSession({ kind: "anonymous" });
      return undefined;
    }
    try {
      const claims = await api.verifySession();
      setSession({ kind: "authenticated", claims });
      return claims;
    } catch {
      try {
        const claims = await api.restoreSession();
        setSession({ kind: "authenticated", claims });
        return claims;
      } catch {
        setSession({ kind: "anonymous" });
        return undefined;
      }
    }
  }

  // Defer the initial restore to a macrotask so the mount effect doesn't call
  // setState synchronously (state already starts as "loading"); the session
  // resolves a tick later with no visible difference.
  useEffect(() => {
    const handle = window.setTimeout(() => void restore(), 0);
    return () => window.clearTimeout(handle);
  }, []);
  return { session, restore, setSession };
}

const SITE_TITLE = "m-stash — Auth and user data for AI-built apps";
const STATIC_PAGE_TITLES: Record<string, string> = {
  "/": SITE_TITLE,
  "/discover": SITE_TITLE,
  "/guide": "Build guide: ship the app, skip the backend setup — m-stash",
  "/tutorials": "Tutorials: build on m-stash in minutes — m-stash",
  "/vibe": "Vibe lab: describe your app, get its backend — m-stash",
  "/public": "Live public data — m-stash",
  "/faq": "FAQ — m-stash",
  "/privacy": "Privacy Policy — m-stash",
  "/console": "Builder console — m-stash",
  "/admin": "Operator console — m-stash",
  "/login": "Log in — m-stash",
  "/signup": "Sign up — m-stash",
  "/forgot-password": "Reset password — m-stash",
  "/reset-password": "Reset password — m-stash",
  "/verify-email": "Verify email — m-stash",
};

// Mirrors the server-rendered titles (seo.go) so client-side navigation keeps
// the tab title in sync; record pages refine it once their data loads.
function titleForPath(pathname: string): string {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (STATIC_PAGE_TITLES[path]) return STATIC_PAGE_TITLES[path];
  if (path === "/app" || path.startsWith("/app/")) return "Workspace — m-stash";
  const [first, second, third] = path.slice(1).split("/");
  if (first === "vibe") return "A backend sketched with m-stash";
  if (first === "tutorials") return "Tutorial — m-stash";
  if (first === "public") {
    return third
      ? `${third} · ${second} — m-stash`
      : `${second} · public data — m-stash`;
  }
  if (third) return `${third} · ${second} by @${first} — m-stash`;
  if (second) return `${second} by @${first} — m-stash`;
  return `@${first} — m-stash`;
}

function RouteTitle() {
  const { pathname } = useLocation();
  useEffect(() => {
    document.title = titleForPath(pathname);
  }, [pathname]);
  return null;
}

function usePageTitle(title: string | undefined) {
  useEffect(() => {
    if (title) document.title = title;
  }, [title]);
}

function App() {
  const browserSession = useBrowserSession();
  return (
    <BrowserRouter>
      <ToastProvider>
      <RouteTitle />
      <SessionContext.Provider value={browserSession.session}>
        <Routes>
          <Route path="/" element={<Navigate replace to="/discover" />} />
          <Route path="/discover" element={<NamespaceLookupPage />} />
          <Route path="/guide" element={<GuidePage />} />
          <Route path="/tutorials" element={<TutorialsPage />} />
          <Route path="/tutorials/:slug" element={<TutorialPage />} />
          <Route path="/vibe" element={<VibePage />} />
          <Route path="/vibe/:shareId" element={<VibePage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route path="/faq" element={<FAQPage />} />
          <Route path="/console" element={<ConsolePage />} />
          <Route path="/admin" element={<OperatorConsolePage />} />
          <Route
            path="/login"
            element={
              <AuthenticationPage
                mode="login"
                onAuthenticated={browserSession.restore}
              />
            }
          />
          <Route
            path="/signup"
            element={
              <AuthenticationPage
                mode="signup"
                onAuthenticated={browserSession.restore}
              />
            }
          />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/verify-email" element={<VerifyEmailPage />} />
          <Route
            path="/app"
            element={
              <Workspace
                session={browserSession.session}
                setSession={browserSession.setSession}
              />
            }
          >
            <Route index element={<WorkspaceIndexRoute />} />
            <Route
              path="resources/:type"
              element={<PersonalDashboardRoute />}
            />
            <Route
              path="resources/:type/new"
              element={<PersonalEditorRoute />}
            />
            <Route
              path="resources/:type/:slug"
              element={<PersonalEditorRoute />}
            />
            <Route path="shared" element={<SharedHomeRoute />} />
            <Route path="shared/:type" element={<SharedDashboardRoute />} />
            <Route path="shared/:type/new" element={<SharedEditorRoute />} />
            <Route path="shared/:type/:slug" element={<SharedEditorRoute />} />
            <Route path="namespace" element={<NamespaceSettingsRoute />} />
            <Route path="guide" element={<GuideContent />} />
            <Route path="*" element={<WorkspaceIndexRoute />} />
          </Route>
          <Route path="/public" element={<PublicSharedDataPage />} />
          <Route
            path="/public/:type"
            element={<PublicSharedResourceCollectionPage />}
          />
          <Route
            path="/public/:type/:slug"
            element={<PublicSharedResourcePage />}
          />
          <Route
            path="/:username/:type/:slug"
            element={<PublicResourcePage />}
          />
          <Route
            path="/:username/:type"
            element={<PublicResourceCollectionPage />}
          />
          <Route path="/:username" element={<PublicNamespacePage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </SessionContext.Provider>
      </ToastProvider>
    </BrowserRouter>
  );
}

// oauthProviderName renders a provider id (e.g. "github") as a display name.
function oauthProviderName(provider: string) {
  switch (provider) {
    case "github":
      return "GitHub";
    case "google":
      return "Google";
    default:
      return provider.charAt(0).toUpperCase() + provider.slice(1);
  }
}

// oauthLabel renders a provider id (e.g. "github") as a human button label.
function oauthLabel(provider: string) {
  return `Continue with ${oauthProviderName(provider)}`;
}

// oauthErrorMessage maps the backend's oauth_error codes to friendly copy.
function oauthErrorMessage(code: string) {
  switch (code) {
    case "account_exists_link_required":
      return "An account with this email already exists. Sign in with your password, then connect this provider from Connected accounts in your profile settings.";
    case "identity_already_linked":
      return "That provider account is already linked to another user.";
    case "email_unverified":
      return "Your provider account has no verified email, so we can't sign you in.";
    case "app_full":
      return "This deployment has reached its user limit.";
    case "provider_denied":
      return "Sign-in was cancelled.";
    default:
      return "Social sign-in failed. Please try again.";
  }
}

function AuthenticationPage({
  mode,
  onAuthenticated,
}: {
  mode: "login" | "signup";
  onAuthenticated: () => Promise<UserClaims | undefined>;
}) {
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [username, setUsername] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [providers, setProviders] = useState<string[]>([]);
  const [emailEnabled, setEmailEnabled] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(false);
  const isSignUp = mode === "signup";
  const usernameIssue = username ? usernameValidationMessage(username) : "";

  // Discover which social-login adapters and email capabilities this deployment
  // enabled so we only show buttons that will actually work.
  useEffect(() => {
    let active = true;
    api
      .getServiceManifest()
      .then((manifest) => {
        if (active) {
          setProviders(manifest.oauthProviders);
          setEmailEnabled(manifest.emailEnabled);
        }
      })
      .catch(() => {
        if (active) {
          setProviders([]);
          setEmailEnabled(false);
        }
      });
    return () => {
      active = false;
    };
  }, []);

  // Complete a social login when the provider redirect lands back here with a
  // one-time ?oauth_code (or ?oauth_error). The ticket is scrubbed from the URL
  // immediately so it can't be replayed, bookmarked, or leaked via history.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("oauth_code");
    const oauthError = params.get("oauth_error");
    if (!code && !oauthError) return;
    window.history.replaceState({}, "", window.location.pathname);
    if (oauthError) {
      // oxlint-disable-next-line react/set-state-in-effect -- syncing UI with the URL the provider redirected us back to.
      setError(oauthErrorMessage(oauthError));
      return;
    }
    if (!code) return;
    // oxlint-disable-next-line react/set-state-in-effect -- syncing UI with the URL the provider redirected us back to.
    setOauthBusy(true);
    api
      .exchangeOAuthCode(code)
      .then(async () => {
        await onAuthenticated();
        navigate("/app/resources/record");
      })
      .catch((requestError) => {
        setError(messageFromError(requestError));
      })
      .finally(() => {
        setOauthBusy(false);
      });
  }, [navigate, onAuthenticated]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (isSignUp) {
      const issue = usernameValidationMessage(username);
      if (issue) {
        setError(`Choose a valid username. ${issue}`);
        return;
      }
    }
    setSubmitting(true);
    try {
      if (isSignUp)
        await api.signUpWithNamespace(
          email,
          password,
          normalizeUsername(username),
        );
      else await api.logIn(email, password);
      await onAuthenticated();
      navigate("/app/resources/record");
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="auth-page">
      <Link className="wordmark" to="/discover">
        <Wordmark />
      </Link>
      <section className="auth-panel" aria-labelledby="auth-title">
        <p className="eyebrow">
          Hosted demo app
        </p>
        <h1 id="auth-title">
          {isSignUp ? "Create a demo user." : "Sign in to the demo."}
        </h1>
        <p className="auth-intro">
          {isSignUp
            ? "This creates an example user for the hosted demo, not a developer account. To add m-stash to your app, start with the builder quickstart."
            : "This signs you in to the hosted example app. Your own app's users sign up in your product, through the m-stash API."}
        </p>
        <form onSubmit={submit}>
          <label>
            Email
            <input
              autoComplete="email"
              inputMode="email"
              onChange={(event) => setEmail(event.target.value)}
              required
              type="email"
              value={email}
            />
          </label>
          <label>
            Password
            <input
              autoComplete={isSignUp ? "new-password" : "current-password"}
              minLength={12}
              onChange={(event) => setPassword(event.target.value)}
              required
              type="password"
              value={password}
            />
          </label>
          {isSignUp && (
            <label>
              Username
              <input
                autoCapitalize="none"
                autoComplete="username"
                aria-describedby="username-help"
                aria-invalid={Boolean(usernameIssue)}
                maxLength={32}
                onChange={(event) =>
                  setUsername(normalizeUsername(event.target.value))
                }
                required
                spellCheck={false}
                value={username}
              />
              <small
                className={
                  usernameIssue
                    ? "username-feedback invalid"
                    : username
                      ? "username-feedback valid"
                      : "username-feedback"
                }
                id="username-help"
              >
                {usernameIssue || username
                  ? usernameIssue || `Public profile: ${window.location.origin}/${username}`
                  : "Use 3-32 lowercase letters or numbers, with single - or _ separators."}
              </small>
            </label>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button
            className="button primary full-width"
            disabled={submitting || Boolean(usernameIssue)}
            type="submit"
          >
            {submitting ? (
              <LoaderCircle aria-hidden="true" className="spin" size={17} />
            ) : (
              <ChevronRight aria-hidden="true" size={17} />
            )}
            {isSignUp ? "Create demo user" : "Sign in to demo"}
          </button>
        </form>
        {providers.length > 0 && (
          <div className="oauth-options">
            <div className="oauth-divider">
              <span>or continue with</span>
            </div>
            {providers.map((provider) => (
              <button
                key={provider}
                className="button secondary full-width"
                disabled={oauthBusy || submitting}
                onClick={() => {
                  const redirectUri = `${window.location.origin}/${isSignUp ? "signup" : "login"}`;
                  window.location.assign(
                    api.oauthStartUrl(provider, redirectUri),
                  );
                }}
                type="button"
              >
                {oauthBusy ? (
                  <LoaderCircle aria-hidden="true" className="spin" size={17} />
                ) : (
                  <LogIn aria-hidden="true" size={17} />
                )}
                {oauthLabel(provider)}
              </button>
            ))}
          </div>
        )}
        <p className="auth-switch">
          {isSignUp ? "Already tried the demo?" : "New to the demo?"} {" "}
          <Link to={isSignUp ? "/login" : "/signup"}>
            {isSignUp ? "Sign in" : "Create a demo user"}
          </Link>
        </p>
        {!isSignUp && emailEnabled && (
          <p className="auth-switch">
            <Link to="/forgot-password">Forgot your password?</Link>
          </p>
        )}
        <Link className="auth-guide-link" to="/guide">
          <ShieldCheck aria-hidden="true" size={16} /> Builder quickstart
        </Link>
        <nav className="auth-policy-links" aria-label="Account information">
          <Link to="/privacy">Privacy</Link>
          <Link to="/faq">FAQ</Link>
        </nav>
      </section>
    </main>
  );
}

// recoveryReturn picks where the hosted recovery pages send people afterwards.
// Links can be minted for any app on this deployment, but only the hosted demo
// app and the builder console sign in here; other apps' users go back to them.
function recoveryReturn(isConsole: boolean, appParam?: string) {
  if (isConsole) return { to: "/console", label: "builder console" };
  if (!appParam || appParam === api.publishableKey()) return { to: "/login", label: "sign in" };
  return null;
}

// takeLinkToken reads the single-use ?token= from an emailed link once and
// scrubs it from the address bar so it can't linger in history or be shared.
function takeLinkToken() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("token")?.trim() ?? "";
  if (params.has("token")) {
    params.delete("token");
    const query = params.toString();
    window.history.replaceState({}, "", window.location.pathname + (query ? `?${query}` : ""));
  }
  return token;
}

function RecoveryShell({
  eyebrow,
  title,
  titleId,
  children,
  back,
}: {
  eyebrow: string;
  title: string;
  titleId: string;
  children: React.ReactNode;
  back: ReturnType<typeof recoveryReturn>;
}) {
  return (
    <main className="auth-page">
      <Link className="wordmark" to="/discover">
        <Wordmark />
      </Link>
      <section className="auth-panel" aria-labelledby={titleId}>
        <p className="eyebrow">{eyebrow}</p>
        <h1 id={titleId}>{title}</h1>
        {children}
        {back && (
          <p className="auth-switch">
            <Link to={back.to}>Back to {back.label}</Link>
          </p>
        )}
      </section>
    </main>
  );
}

function ForgotPasswordPage() {
  const [searchParams] = useSearchParams();
  const isConsole = searchParams.get("console") === "1";
  const appParam = searchParams.get("app")?.trim() || undefined;
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [sentMessage, setSentMessage] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      const result = isConsole
        ? await api.builderRequestPasswordReset(email)
        : await api.requestPasswordReset(email, appParam);
      setSentMessage(result.message ?? "Check your inbox for a reset link.");
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <RecoveryShell
      back={recoveryReturn(isConsole, appParam)}
      eyebrow={isConsole ? "Builder console" : "Account recovery"}
      title="Reset your password."
      titleId="forgot-title"
    >
      <p className="auth-intro">
        Enter your account&rsquo;s email. If it matches an account, we&rsquo;ll send a
        single-use link that expires in an hour.
      </p>
      {sentMessage ? (
        <p className="save-state" role="status">
          <Check aria-hidden="true" size={16} /> {sentMessage}
        </p>
      ) : (
        <form onSubmit={submit}>
          <label>
            Email
            <input
              autoComplete="email"
              inputMode="email"
              onChange={(event) => setEmail(event.target.value)}
              required
              type="email"
              value={email}
            />
          </label>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button className="button primary full-width" disabled={submitting} type="submit">
            {submitting ? (
              <LoaderCircle aria-hidden="true" className="spin" size={17} />
            ) : (
              <ChevronRight aria-hidden="true" size={17} />
            )}
            Send reset link
          </button>
        </form>
      )}
    </RecoveryShell>
  );
}

function ResetPasswordPage() {
  const [searchParams] = useSearchParams();
  const isConsole = searchParams.get("console") === "1";
  const appParam = searchParams.get("app")?.trim() || undefined;
  const [token] = useState(takeLinkToken);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const back = recoveryReturn(isConsole, appParam);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (password !== confirmation) {
      setError("The passwords don't match.");
      return;
    }
    setError("");
    setSubmitting(true);
    try {
      if (isConsole) await api.builderConfirmPasswordReset(token, password);
      else await api.confirmPasswordReset(token, password, appParam);
      setDone(true);
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <RecoveryShell
      back={done ? null : back}
      eyebrow={isConsole ? "Builder console" : "Account recovery"}
      title={done ? "Password updated." : "Choose a new password."}
      titleId="reset-title"
    >
      {done ? (
        <>
          <p className="save-state" role="status">
            <Check aria-hidden="true" size={16} /> Your password is reset and your email is
            verified. For safety, you&rsquo;ve been signed out everywhere.
          </p>
          {back ? (
            <Link className="button primary full-width" to={back.to}>
              Continue to {back.label}
            </Link>
          ) : (
            <p className="auth-intro">You can close this tab and sign in to your app.</p>
          )}
        </>
      ) : !token ? (
        <p className="form-error" role="alert">
          This link is missing its reset token. Request a new password reset link.
        </p>
      ) : (
        <form onSubmit={submit}>
          <label>
            New password
            <input
              autoComplete="new-password"
              maxLength={72}
              minLength={12}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="at least 12 characters"
              required
              type="password"
              value={password}
            />
          </label>
          <label>
            Confirm new password
            <input
              autoComplete="new-password"
              maxLength={72}
              minLength={12}
              onChange={(event) => setConfirmation(event.target.value)}
              required
              type="password"
              value={confirmation}
            />
          </label>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button className="button primary full-width" disabled={submitting} type="submit">
            {submitting ? (
              <LoaderCircle aria-hidden="true" className="spin" size={17} />
            ) : (
              <KeyRound aria-hidden="true" size={17} />
            )}
            Set new password
          </button>
        </form>
      )}
    </RecoveryShell>
  );
}

// VerifyEmailPage confirms only on an explicit click: link scanners and
// prefetchers that open emailed URLs must not be able to verify an address.
function VerifyEmailPage() {
  const [searchParams] = useSearchParams();
  const isConsole = searchParams.get("console") === "1";
  const appParam = searchParams.get("app")?.trim() || undefined;
  const [token] = useState(takeLinkToken);
  const [status, setStatus] = useState<"ready" | "verifying" | "verified" | "error">(token ? "ready" : "error");
  const [error, setError] = useState(token ? "" : "This link is missing its verification token.");
  const back = recoveryReturn(isConsole, appParam);

  async function confirm() {
    setStatus("verifying");
    setError("");
    try {
      if (isConsole) await api.builderConfirmEmailVerification(token);
      else await api.confirmEmailVerification(token, appParam);
      setStatus("verified");
    } catch (requestError) {
      setStatus("error");
      setError(messageFromError(requestError));
    }
  }

  return (
    <RecoveryShell
      back={status === "verified" ? null : back}
      eyebrow={isConsole ? "Builder console" : "Email verification"}
      title={
        status === "verified"
          ? "Email verified."
          : status === "error"
            ? "This link didn't work."
            : "Confirm your email."
      }
      titleId="verify-title"
    >
      {(status === "ready" || status === "verifying") && (
        <>
          <p className="auth-intro">
            Confirm that this inbox belongs to you. If you didn&rsquo;t create an
            account, close this page and nothing will change.
          </p>
          <button
            className="button primary full-width"
            disabled={status === "verifying"}
            onClick={() => void confirm()}
            type="button"
          >
            {status === "verifying" ? (
              <LoaderCircle aria-hidden="true" className="spin" size={17} />
            ) : (
              <Check aria-hidden="true" size={17} />
            )}
            Confirm my email
          </button>
        </>
      )}
      {status === "verified" &&
        (back ? (
          <Link className="button primary full-width" to={back.to}>
            Continue to {back.label}
          </Link>
        ) : (
          <p className="auth-intro">Your email address is confirmed. You can close this tab.</p>
        ))}
      {status === "error" && (
        <>
          <p className="form-error" role="alert">
            {error}
          </p>
          <p className="auth-intro">
            Links work once and expire after 24 hours. Sign in to request a new one.
          </p>
        </>
      )}
    </RecoveryShell>
  );
}

function Workspace({
  session,
  setSession,
}: {
  session: SessionState;
  setSession: (state: SessionState) => void;
}) {
  if (session.kind === "loading") return <LoadingPage />;
  if (session.kind === "anonymous") return <Navigate replace to="/login" />;
  return <WorkspaceGate claims={session.claims} setSession={setSession} />;
}

function WorkspaceGate({
  claims,
  setSession,
}: {
  claims: UserClaims;
  setSession: (state: SessionState) => void;
}) {
  const [namespace, setNamespace] = useState<Namespace>();
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void api
      .getNamespace()
      .then((value) => {
        if (active) setNamespace(value);
      })
      .catch((requestError) => {
        if (
          requestError instanceof APIError &&
          requestError.status === 404 &&
          claims.role === "admin"
        ) {
          return;
        }
        if (active) setError(messageFromError(requestError));
      });
    return () => {
      active = false;
    };
  }, [claims.role]);

  if (error)
    return <StatePage title="Could not load your workspace" detail={error} />;
  if (!namespace && claims.role !== "admin") return <LoadingPage />;
  return (
    <WorkspaceShell
      claims={claims}
      namespace={namespace}
      setSession={setSession}
    >
      <Outlet context={{ namespace, claims } satisfies WorkspaceContext} />
    </WorkspaceShell>
  );
}

type WorkspaceContext = {
  namespace?: Namespace;
  claims: UserClaims;
};

function useWorkspace(): WorkspaceContext {
  return useOutletContext<WorkspaceContext>();
}

function WorkspaceIndexRoute() {
  const { namespace, claims } = useWorkspace();
  return (
    <Navigate
      replace
      to={claims.role === "admin" || !namespace ? "/app/shared" : "/app/resources/record"}
    />
  );
}

function PersonalDashboardRoute() {
  const { namespace } = useWorkspace();
  return namespace ? (
    <NamespaceDashboard scope="personal" canWrite />
  ) : (
    <Navigate replace to="/app/shared" />
  );
}

function PersonalEditorRoute() {
  const { namespace } = useWorkspace();
  return namespace ? (
    <NamespaceResourceEditor
      scope="personal"
      canWrite
      username={namespace.slug}
      namespacePublic={namespace.isPublic}
    />
  ) : (
    <Navigate replace to="/app/shared" />
  );
}

function SharedHomeRoute() {
  const { claims } = useWorkspace();
  return <SharedDataHome canWrite={claims.role === "admin"} />;
}

function SharedDashboardRoute() {
  const { claims } = useWorkspace();
  return <NamespaceDashboard scope="shared" canWrite={claims.role === "admin"} />;
}

function SharedEditorRoute() {
  const { claims } = useWorkspace();
  return (
    <NamespaceResourceEditor
      scope="shared"
      canWrite={claims.role === "admin"}
      isAdmin={claims.role === "admin"}
      namespacePublic
    />
  );
}

function NamespaceSettingsRoute() {
  const { namespace, claims } = useWorkspace();
  if (namespace) return <NamespaceSettings />;
  // Password admins have no personal namespace but still need Connected accounts
  // to link or unlink social providers; everyone else goes back to app data.
  if (claims.role === "admin") return <AccountSettings />;
  return <Navigate replace to="/app/shared" />;
}

function WorkspaceShell({
  children,
  claims,
  namespace,
  setSession,
}: {
  children: React.ReactNode;
  claims: UserClaims;
  namespace?: Namespace;
  setSession: (state: SessionState) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const navigate = useNavigate();
  async function logOut() {
    try {
      await api.logOut();
    } finally {
      setSession({ kind: "anonymous" });
      navigate("/discover");
    }
  }
  return (
    <div className="workspace">
      <aside className={menuOpen ? "sidebar open" : "sidebar"}>
        <Link
          className="wordmark"
          to={claims.role === "admin" || !namespace ? "/app/shared" : "/app/resources/record"}
        >
          <Wordmark />
        </Link>
        <nav aria-label="Workspace">
          {claims.role === "admin" && (
            <NavLink onClick={() => setMenuOpen(false)} to="/app/shared">
              <Database aria-hidden="true" size={18} /> App data
            </NavLink>
          )}
          {namespace && (
            <>
              <NavLink
                end
                onClick={() => setMenuOpen(false)}
                to="/app/resources/record"
              >
                <BookOpen aria-hidden="true" size={18} /> User data
              </NavLink>
              <NavLink
                onClick={() => setMenuOpen(false)}
                to="/app/resources/record/new"
              >
                <PenLine aria-hidden="true" size={18} /> Add user data
              </NavLink>
            </>
          )}
          {claims.role !== "admin" && (
            <NavLink onClick={() => setMenuOpen(false)} to="/app/shared">
              <Database aria-hidden="true" size={18} /> App data
            </NavLink>
          )}
          {(namespace || claims.role === "admin") && (
            <NavLink onClick={() => setMenuOpen(false)} to="/app/namespace">
              <Settings aria-hidden="true" size={18} />{" "}
              {namespace ? "Profile" : "Settings"}
            </NavLink>
          )}
          <NavLink onClick={() => setMenuOpen(false)} to="/app/guide">
            <ShieldCheck aria-hidden="true" size={18} /> Builder guide
          </NavLink>
        </nav>
        <div className="sidebar-foot">
          {namespace?.isPublic && (
            <Link className="site-link" to={`/${namespace.slug}`}>
              <Globe2 aria-hidden="true" size={17} /> View namespace{" "}
              <ArrowUpRight aria-hidden="true" size={15} />
            </Link>
          )}
          {claims.role === "admin" && (
            <Link className="site-link" to="/public">
              <Globe2 aria-hidden="true" size={17} /> View deployment public data{" "}
              <ArrowUpRight aria-hidden="true" size={15} />
            </Link>
          )}
          <div className="account-row">
            <span className="avatar small">
              {initials(
                namespace?.displayName || namespace?.slug || claims.email,
              )}
            </span>
            <span>{namespace?.slug ?? "Deployment admin"}</span>
          </div>
          <button
            className="text-button"
            onClick={() => void logOut()}
            type="button"
          >
            <LogOut aria-hidden="true" size={16} /> Log out
          </button>
        </div>
      </aside>
      <div className="workspace-content">
        <header className="mobile-header">
          <button
            aria-expanded={menuOpen}
            aria-label="Toggle workspace navigation"
            className="icon-button"
            onClick={() => setMenuOpen(!menuOpen)}
            title="Toggle navigation"
            type="button"
          >
            <Menu aria-hidden="true" size={21} />
          </button>
          <Link
            className="wordmark"
            to={claims.role === "admin" || !namespace ? "/app/shared" : "/app/resources/record"}
          >
            <Wordmark />
          </Link>
          {claims.role === "admin" ? (
            <Link
              aria-label="Manage shared data"
              className="icon-button"
              title="Manage shared data"
              to="/app/shared"
            >
              <Plus aria-hidden="true" size={21} />
            </Link>
          ) : namespace ? (
            <Link
              aria-label="Create user data record"
              className="icon-button"
              title="Create user data record"
              to="/app/resources/record/new"
            >
              <Plus aria-hidden="true" size={21} />
            </Link>
          ) : (
            <span />
          )}
        </header>
        {children}
      </div>
    </div>
  );
}

function SharedDataHome({ canWrite }: { canWrite: boolean }) {
  const navigate = useNavigate();
  const [type, setType] = useState("config");
  const normalizedType = normalizeResourceType(type);
  const typeIssue = resourceTypeValidationMessage(normalizedType);
  function openBucket(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!typeIssue) navigate(`/app/shared/${normalizedType}`);
  }
  return (
    <main className="dashboard-page shared-data-home">
      <div className="page-heading compact">
          <p className="eyebrow">App management</p>
        <h1>App data</h1>
        <p>
          Manage app-wide config, feature flags, catalogs, and leaderboards.
          Each record has its own access level: private to operators, readable
          by signed-in users, or public to everyone.
        </p>
      </div>
      <section className="workspace-guide-callout">
        <div>
          <p className="eyebrow">
            <Globe2 aria-hidden="true" size={15} /> Public is a visibility,
            not a bucket
          </p>
          <h2>Publish the app facts people need.</h2>
          <p>
            A public config record can expose an app name or version; a private
            config record can hold operator-only details. Both belong in the
            same typed bucket and remain controlled by the deployment.
          </p>
        </div>
        <Link className="button secondary" to="/public">
          <Globe2 aria-hidden="true" size={16} /> View deployment public data
        </Link>
      </section>
      <section className="shared-bucket-selector" aria-labelledby="bucket-selector-title">
        <div>
          <p className="eyebrow">Open or create a bucket</p>
          <h2 id="bucket-selector-title">Choose a data type</h2>
          <p>
            Use a type that names the application concern, such as config,
            catalog, feature-flag, leaderboard, or a custom type.
          </p>
        </div>
        <form className="records-query" onSubmit={openBucket}>
          <label>
            Data type
            <input
              autoCapitalize="none"
              aria-describedby="shared-type-help"
              aria-invalid={Boolean(typeIssue)}
              maxLength={32}
              onChange={(event) => setType(event.target.value)}
              placeholder="config"
              spellCheck={false}
              value={type}
            />
            <small
              className={
                typeIssue ? "username-feedback invalid" : "username-feedback"
              }
              id="shared-type-help"
            >
              {typeIssue || "This type becomes a durable shared-data bucket."}
            </small>
          </label>
          <button className="button primary" disabled={Boolean(typeIssue)} type="submit">
            <ArrowUpRight aria-hidden="true" size={17} /> Open bucket
          </button>
        </form>
        {canWrite && !typeIssue && (
          <Link
            className="button secondary"
            to={`/app/shared/${normalizedType}/new`}
          >
            <Plus aria-hidden="true" size={17} /> Create a {normalizedType} record
          </Link>
        )}
      </section>
      <section className="shared-bucket-grid" aria-label="Suggested shared data buckets">
        {sharedDataBuckets.map((bucket) => (
          <Link key={bucket.type} to={`/app/shared/${bucket.type}`}>
            <span>{bucket.type}</span>
            <h2>{bucket.title}</h2>
            <p>{bucket.description}</p>
            <ArrowUpRight aria-hidden="true" size={17} />
          </Link>
        ))}
      </section>
      {!canWrite && (
        <p className="profile-visibility-note">
          <ShieldCheck aria-hidden="true" size={16} /> You can read shared
          records available to your account. Only deployment administrators can
          create, edit, or publish them.
        </p>
      )}
    </main>
  );
}

function NamespaceDashboard({
  scope,
  canWrite,
}: {
  scope: "personal" | "shared";
  canWrite: boolean;
}) {
  const { type = "record" } = useParams();
  const shared = scope === "shared";
  const routeBase = shared ? "/app/shared" : "/app/resources";
  const scopeLabel = shared ? "Deployment shared data" : "Personal data";
  const visibilityOptions: Array<"all" | ResourceInput["visibility"]> = shared
    ? canWrite
      ? ["all", "private", "authenticated", "public"]
      : ["all", "authenticated", "public"]
    : ["all", "private", "public"];
  const [resources, setResources] = useState<ResourcePreview[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<
    "all" | ResourceInput["visibility"]
  >("all");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [deleting, setDeleting] = useState<string>();
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void api[shared ? "listSharedResources" : "listResources"](type)
      .then((page) => {
        if (active) {
          setResources(page.data);
          setNextCursor(page.page.nextCursor);
        }
      })
      .catch((requestError) => {
        if (active) setError(messageFromError(requestError));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [shared, type]);

  const visibleResources =
    visibility === "all"
      ? resources
      : resources.filter((resource) => resource.visibility === visibility);
  async function loadMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const page = await api[shared ? "listSharedResources" : "listResources"](
        type,
        nextCursor,
      );
      setResources([...resources, ...page.data]);
      setNextCursor(page.page.nextCursor);
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setLoadingMore(false);
    }
  }
  async function removeResource(slug: string) {
    setDeleting(slug);
    try {
      await api[shared ? "deleteSharedResource" : "deleteResource"](type, slug);
      setResources(resources.filter((resource) => resource.slug !== slug));
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setDeleting(undefined);
    }
  }

  return (
    <main className="dashboard-page">
      <div className="page-heading with-action">
        <div>
          <p className="eyebrow">{scopeLabel}</p>
          <h1>{type}s</h1>
        </div>
        {canWrite && (
          <Link className="button primary" to={`${routeBase}/${type}/new`}>
            <Plus aria-hidden="true" size={17} /> New {type}
          </Link>
        )}
      </div>
      <div className="filter-bar" aria-label="Resource visibility">
        {visibilityOptions.map((option) => (
          <button
            className={visibility === option ? "filter active" : "filter"}
            key={option}
            onClick={() => setVisibility(option)}
            type="button"
          >
            {option === "all"
              ? "All"
              : option === "authenticated"
                ? "Signed in"
                : option === "private"
                  ? "Private"
                  : "Public"}
          </button>
        ))}
      </div>
      <section className="workspace-guide-callout">
        <div>
          <p className="eyebrow">
            <ShieldCheck aria-hidden="true" size={15} />{" "}
            {shared ? "One controlled shared scope" : "Your route, your work"}
          </p>
          <h2>
            {shared
              ? "Shared app data stays deployment-controlled."
              : "Every resource belongs to your namespace."}
          </h2>
          <p>
            {shared
              ? "Types are buckets, while visibility belongs to each record. Administrators and trusted backend services control writes; public records appear at deployment URLs under /public."
              : "m-stash derives the namespace from your signed-in account, so a browser cannot write to someone else’s route."}
          </p>
        </div>
        <Link className="button secondary" to={shared ? "/public" : "/app/guide"}>
          {shared ? (
            <>
              <Globe2 aria-hidden="true" size={16} /> Public deployment data
            </>
          ) : (
            <>
              <ShieldCheck aria-hidden="true" size={16} /> How it works
            </>
          )}
        </Link>
      </section>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {loading ? (
        <LoadingRows />
      ) : visibleResources.length === 0 ? (
        <section className="empty-state activation-state">
          <PenLine aria-hidden="true" size={28} />
          <p className="eyebrow">
            {shared ? "Shared application state" : "Start your namespace"}
          </p>
          <h2>No {type}s yet.</h2>
          <p>
            {shared
              ? canWrite
                ? `Create a shared ${type} record, then choose whether it stays private, serves signed-in users, or publishes at /public/${type}/... .`
                : "An administrator has not published shared data of this type yet."
              : `This is your private space — nothing is public until you say so. Create your first ${type} to get started.`}
          </p>
          {canWrite && (
            <Link className="button primary" to={`${routeBase}/${type}/new`}>
              <Plus aria-hidden="true" size={17} /> Create {type}
            </Link>
          )}
        </section>
      ) : (
        <div className="post-list">
          {visibleResources.map((resource) => (
            <article className="post-row" key={resource.id}>
              <div className="post-row-main">
                <div className="post-row-title">
                  <Link to={`${routeBase}/${type}/${resource.slug}`}>
                    {resource.title}
                  </Link>
                  <span
                    className={
                      resource.visibility === "public"
                        ? "status published"
                        : "status"
                    }
                  >
                    {resource.visibility}
                  </span>
                </div>
                <p>{resource.summary || `/${type}/${resource.slug}`}</p>
                <div className="post-meta">
                  <code>
                    /{type}/{resource.slug}
                  </code>
                  <time dateTime={resource.updatedAt}>
                    Updated {displayDate(resource.updatedAt)}
                  </time>
                </div>
              </div>
              {canWrite && (
                <div className="post-row-actions">
                  <Link
                    aria-label={`Edit ${resource.title}`}
                    className="icon-button"
                    title="Edit resource"
                    to={`${routeBase}/${type}/${resource.slug}`}
                  >
                    <FilePenLine aria-hidden="true" size={18} />
                  </Link>
                  <ConfirmButton
                    variant="icon"
                    confirmLabel="Delete resource"
                    ariaLabel={`Delete ${resource.title}`}
                    disabled={deleting === resource.slug}
                    onConfirm={() => void removeResource(resource.slug)}
                  >
                    <Trash2 aria-hidden="true" size={18} />
                  </ConfirmButton>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      {nextCursor && (
        <div className="load-more">
          <button
            className="button secondary"
            disabled={loadingMore}
            onClick={() => void loadMore()}
            type="button"
          >
            {loadingMore && (
              <LoaderCircle aria-hidden="true" className="spin" size={17} />
            )}{" "}
            Load more
          </button>
        </div>
      )}
    </main>
  );
}

function UseInYourApp({
  endpoint,
  appKey,
  publicURL,
  isPublic,
  recordIsPublic,
  visibility,
  shared,
  isAdmin,
}: {
  endpoint: string;
  appKey: string;
  publicURL?: string;
  isPublic: boolean;
  recordIsPublic: boolean;
  visibility: ResourceInput["visibility"];
  shared: boolean;
  isAdmin: boolean;
}) {
  const [lang, setLang] = useState<"curl" | "js" | "python">("curl");
  const [copied, setCopied] = useState(false);
  const key = appKey || "pk_your_app_key";
  const authenticated = !isPublic;
  const accessDenied = shared && visibility === "private" && !isAdmin;
  const accessNote = isPublic
    ? "Public records can be read by anyone. No user login is required."
    : shared
      ? visibility === "authenticated"
        ? "Available to signed-in users. The request needs a valid session or access token."
        : isAdmin
          ? "Private app data requires an admin session or server key. Never put a server key in browser code."
          : "Private app data is restricted to administrators and trusted servers. Your account cannot read it."
      : recordIsPublic
        ? "This record is Public, but your profile is private. Your signed-in account can still read it."
        : "This private record is available to your signed-in account. Browser examples use your current session; server examples need an access token from login.";
  const snippets: Record<"curl" | "js" | "python", string> = authenticated
    ? {
        curl: `curl "${endpoint}" \\\n  -H "X-M-Stash-App: ${key}" \\\n  -H "Authorization: Bearer $ACCESS_TOKEN"`,
        js: `const res = await fetch("${endpoint}", {\n  credentials: "include",\n  headers: { "X-M-Stash-App": "${key}" },\n});\nif (!res.ok) throw new Error("Request failed: " + res.status);\nconst { data } = await res.json();`,
        python: `import os\nimport requests\n\nres = requests.get(\n    "${endpoint}",\n    headers={\n        "X-M-Stash-App": "${key}",\n        "Authorization": f"Bearer {os.environ['ACCESS_TOKEN']}",\n    },\n)\nres.raise_for_status()\nprint(res.json()["data"])`,
      }
    : {
        curl: `curl "${endpoint}" \\\n  -H "X-M-Stash-App: ${key}"`,
        js: `const res = await fetch("${endpoint}", {\n  headers: { "X-M-Stash-App": "${key}" },\n});\nif (!res.ok) throw new Error("Request failed: " + res.status);\nconst { data } = await res.json();`,
        python: `import requests\n\nres = requests.get(\n    "${endpoint}",\n    headers={"X-M-Stash-App": "${key}"},\n)\nres.raise_for_status()\nprint(res.json()["data"])`,
      };
  async function copy() {
    try {
      await navigator.clipboard.writeText(snippets[lang]);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable; ignore.
    }
  }
  return (
    <section className="use-in-app">
      <div className="use-in-app-head">
        <p className="eyebrow">
          <Code2 aria-hidden="true" size={15} /> Use in your app
        </p>
        {isPublic && publicURL ? (
          <a
            className="use-in-app-url"
            href={publicURL}
            rel="noreferrer"
            target="_blank"
          >
            {publicURL} <ArrowUpRight aria-hidden="true" size={13} />
          </a>
        ) : (
          <span className="use-in-app-note">{accessNote}</span>
        )}
      </div>
      {isPublic && <p className="use-in-app-access">{accessNote}</p>}
      {accessDenied ? (
        <p className="use-in-app-note">
          Ask an app administrator for access or have a trusted server make
          this request. No user-level snippet can read this private app data.
        </p>
      ) : (
        <>
          <div
            aria-label="Snippet language"
            className="use-in-app-tabs"
            role="tablist"
          >
            {(["curl", "js", "python"] as const).map((option) => (
              <button
                aria-selected={lang === option}
                className={lang === option ? "active" : ""}
                key={option}
                onClick={() => setLang(option)}
                role="tab"
                type="button"
              >
                {option === "curl"
                  ? "cURL"
                  : option === "js"
                    ? "JavaScript"
                    : "Python"}
              </button>
            ))}
          </div>
          <pre className="use-in-app-code">
            <code>{snippets[lang]}</code>
          </pre>
          {authenticated && lang !== "js" && (
            <p className="use-in-app-note">
              Set ACCESS_TOKEN from the <code>token</code> returned by
              <code> POST /v1/auth/login</code> (or use an app secret on a
              trusted server). Keep credentials out of browser code and source
              control.
            </p>
          )}
          <button
            className="button secondary use-in-app-copy"
            onClick={() => void copy()}
            type="button"
          >
            {copied ? (
              <>
                <Check aria-hidden="true" size={15} /> Copied
              </>
            ) : (
              <>
                <Copy aria-hidden="true" size={15} /> Copy snippet
              </>
            )}
          </button>
        </>
      )}
    </section>
  );
}

function NamespaceResourceEditor({
  scope,
  canWrite,
  username,
  isAdmin = false,
  namespacePublic = true,
}: {
  scope: "personal" | "shared";
  canWrite: boolean;
  username?: string;
  isAdmin?: boolean;
  namespacePublic?: boolean;
}) {
  const { type = "record", slug } = useParams();
  const navigate = useNavigate();
  const shared = scope === "shared";
  const routeBase = shared ? "/app/shared" : "/app/resources";
  const creating = !slug;
  const [resource, setResource] = useState<ResourceInput>(emptyResource);
  const [loading, setLoading] = useState(!creating);
  const [saving, setSaving] = useState(false);
  const [mode, setMode] = useState<"write" | "preview">("write");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [slugTouched, setSlugTouched] = useState(false);
  const canReadPublicly =
    resource.visibility === "public" && (shared || namespacePublic);

  useEffect(() => {
    if (!slug) return;
    let active = true;
    void api[shared ? "getSharedResource" : "getResource"](type, slug)
      .then((value) => {
        if (active) setResource(value);
      })
      .catch((requestError) => {
        if (active) setError(messageFromError(requestError));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [shared, slug, type]);

  function update<K extends keyof ResourceInput>(
    key: K,
    value: ResourceInput[K],
  ) {
    setResource({ ...resource, [key]: value });
    setSaved(false);
    setError("");
  }
  async function save() {
    setSaving(true);
    setError("");
    try {
      if (creating) {
        const slugValue =
          resource.slug || slugify(resource.title) || `${type}-${Date.now()}`;
        const created = await api[
          shared ? "createSharedResource" : "createResource"
        ](type, { ...resource, slug: slugValue });
        navigate(`${routeBase}/${type}/${created.slug}`, { replace: true });
      } else if (slug) {
        const updated = await api[
          shared ? "saveSharedResource" : "saveResource"
        ](type, slug, resource);
        setResource(updated);
        setSaved(true);
      }
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setSaving(false);
    }
  }

  if (!canWrite)
    return (
      <StatePage
        title="Shared data is read-only"
        detail="Only deployment administrators can edit shared records."
      />
    );
  if (loading) return <LoadingPage />;
  if (error && !resource.title && !creating)
    return <StatePage title="Could not open this resource" detail={error} />;
  return (
    <main className="editor-page">
      <header className="editor-header">
        <Link className="back-link" to={`${routeBase}/${type}`}>
          <ArrowLeft aria-hidden="true" size={17} /> {type}s
        </Link>
        <div className="editor-controls">
          <p aria-live="polite" className="save-state">
            {saved && (
              <>
                <Check aria-hidden="true" size={15} /> Saved
              </>
            )}
          </p>
          <button
            className="button primary"
            disabled={saving}
            onClick={() => void save()}
            type="button"
          >
            {saving ? (
              <LoaderCircle aria-hidden="true" className="spin" size={16} />
            ) : (
              <Save aria-hidden="true" size={16} />
            )}
            {creating ? `Create ${type}` : "Save changes"}
          </button>
        </div>
      </header>
      <div className="editor-canvas">
        <input
          aria-label="Resource title"
          className="title-input"
          maxLength={200}
          onChange={(event) => {
            const title = event.target.value;
            setResource((current) => ({
              ...current,
              title,
              slug: creating && !slugTouched ? slugify(title) : current.slug,
            }));
            setSaved(false);
            setError("");
          }}
          placeholder={`Untitled ${type}`}
          value={resource.title}
        />
        {creating ? (
          <label className="slug-field">
            Link
            <input
              autoCapitalize="none"
              maxLength={64}
              onChange={(event) => {
                setSlugTouched(true);
                update("slug", event.target.value.toLowerCase());
              }}
              pattern="[a-z0-9]+(-[a-z0-9]+)*"
              placeholder="auto-from-title"
              value={resource.slug}
            />
            <small>
              Auto-generated from the title — edit if you want. Lives at /{type}/
              {resource.slug || "…"}.
            </small>
          </label>
        ) : (
          <p className="eyebrow">
            /{type}/{slug}
          </p>
        )}
        <textarea
          aria-label="Resource summary"
          className="summary-input"
          maxLength={500}
          onChange={(event) => update("summary", event.target.value)}
          placeholder="What this is and why it matters."
          rows={2}
          value={resource.summary}
        />
        <label className="visibility-select">
          Visibility
          <select
            onChange={(event) =>
              update(
                "visibility",
                event.target.value as ResourceInput["visibility"],
              )
            }
            value={resource.visibility}
          >
            <option value="private">Private</option>
            {shared && <option value="authenticated">Signed-in users</option>}
            <option value="public">Public</option>
          </select>
          <small>
            {shared
              ? `Signed-in entries are visible to every account. Public entries are available without an account at /public/${type}/${resource.slug || "your-record"}.`
              : "Public entries resolve through your username/type/slug route."}
          </small>
        </label>
        <div className="editor-mode" role="tablist" aria-label="Resource mode">
          <button
            aria-selected={mode === "write"}
            className={mode === "write" ? "active" : ""}
            onClick={() => setMode("write")}
            role="tab"
            type="button"
          >
            Edit
          </button>
          <button
            aria-selected={mode === "preview"}
            className={mode === "preview" ? "active" : ""}
            onClick={() => setMode("preview")}
            role="tab"
            type="button"
          >
            Preview
          </button>
        </div>
        {mode === "write" ? (
          <textarea
            aria-label="Resource content in Markdown"
            className="content-editor"
            onChange={(event) => update("content", event.target.value)}
            placeholder="Describe the record or add Markdown content..."
            value={resource.content}
          />
        ) : (
          <article className="markdown-body preview-body">
            <Markdown
              content={resource.content || "*Nothing to preview yet.*"}
            />
          </article>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {!creating && slug && (
          <UseInYourApp
            appKey={api.publishableKey()}
            endpoint={
              canReadPublicly
                ? shared
                  ? `${window.location.origin}/v1/public/shared/resources/${type}/${slug}`
                  : `${window.location.origin}/v1/public/${username ?? ""}/${type}/${slug}`
                : shared
                  ? `${window.location.origin}/v1/shared/resources/${type}/${slug}`
                  : `${window.location.origin}/v1/me/resources/${type}/${slug}`
            }
            isPublic={canReadPublicly}
            recordIsPublic={resource.visibility === "public"}
            visibility={resource.visibility}
            isAdmin={isAdmin}
            publicURL={
              shared
                ? `${window.location.origin}/public/${type}/${slug}`
                : username
                  ? `${window.location.origin}/${username}/${type}/${slug}`
                  : undefined
            }
                shared={shared}
          />
        )}
      </div>
    </main>
  );
}

// ConnectedAccountsSection lets a signed-in user link or unlink social login
// providers. It completes the provider redirect (?oauth_code) in place, scrubbing
// the one-time ticket from the URL before exchanging it so it can't be replayed.
function ConnectedAccountsSection() {
  const { claims } = useWorkspace();
  const [providers, setProviders] = useState<string[]>([]);
  const [emailEnabled, setEmailEnabled] = useState(false);
  const [identities, setIdentities] = useState<UserIdentity[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyProvider, setBusyProvider] = useState("");
  const [sendingVerification, setSendingVerification] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const reload = useCallback(async () => {
    const [manifest, linked] = await Promise.all([
      api.getServiceManifest(),
      api.listIdentities(),
    ]);
    setProviders(manifest.oauthProviders);
    setEmailEnabled(manifest.emailEnabled);
    setIdentities(linked);
  }, []);

  // Load the deployment's enabled providers and the user's current links.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [manifest, linked] = await Promise.all([
          api.getServiceManifest(),
          api.listIdentities(),
        ]);
        if (!active) return;
        setProviders(manifest.oauthProviders);
        setEmailEnabled(manifest.emailEnabled);
        setIdentities(linked);
      } catch (requestError) {
        if (active) setError(messageFromError(requestError));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // Complete a provider link when the redirect lands back here with a one-time
  // ?oauth_code (or ?oauth_error). The ticket is scrubbed from the URL first so
  // it can't be replayed, bookmarked, or leaked via browser history.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("oauth_code");
    const oauthError = params.get("oauth_error");
    if (!code && !oauthError) return;
    window.history.replaceState({}, "", window.location.pathname);
    if (oauthError) {
      // oxlint-disable-next-line react/set-state-in-effect -- syncing UI with the URL the provider redirected us back to.
      setError(oauthErrorMessage(oauthError));
      return;
    }
    if (!code) return;
    // oxlint-disable-next-line react/set-state-in-effect -- syncing UI with the URL the provider redirected us back to.
    setBusyProvider("__callback__");
    api
      .exchangeOAuthCode(code)
      .then(() => reload())
      .then(() => setNotice("Account connected."))
      .catch((requestError) => setError(messageFromError(requestError)))
      .finally(() => setBusyProvider(""));
  }, [reload]);

  function connect(provider: string) {
    setError("");
    setNotice("");
    setBusyProvider(provider);
    void api
      .startIdentityLink(provider, `${window.location.origin}/app/namespace`)
      .then((authorizeUrl) => {
        if (!authorizeUrl) throw new Error("Could not start linking.");
        window.location.assign(authorizeUrl);
      })
      .catch((requestError) => {
        setError(messageFromError(requestError));
        setBusyProvider("");
      });
  }

  async function disconnect(provider: string) {
    setError("");
    setNotice("");
    setBusyProvider(provider);
    try {
      await api.unlinkIdentity(provider);
      await reload();
      setNotice(`Disconnected ${oauthProviderName(provider)}.`);
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setBusyProvider("");
    }
  }

  const linkedProviders = new Set(
    identities.map((identity) => identity.provider),
  );
  const connectable = providers.filter(
    (provider) => !linkedProviders.has(provider),
  );
  const busy = busyProvider !== "";
  const isEmailVerified = Boolean(claims.emailVerified);

  async function resendVerification() {
    setError("");
    setNotice("");
    setSendingVerification(true);
    try {
      const res = await api.requestEmailVerification();
      if (res.alreadyVerified) setNotice("Your email is already verified.");
      else setNotice("Verification link sent. Check your inbox.");
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setSendingVerification(false);
    }
  }

  return (
    <section className="connected-accounts">
      <div className="connected-accounts-head">
        <h2>Connected accounts</h2>
        <p>
          Link GitHub or Google to sign in without a password. You can disconnect
          a provider as long as one sign-in method remains.
        </p>
      </div>
      {emailEnabled && (
        <div className="identity-row email-identity-row">
          <div className="identity-meta">
            <span className="identity-provider">Email</span>
            <span className="identity-detail">
              {claims.email} · {isEmailVerified ? "Verified" : "Unverified"}
            </span>
          </div>
          {!isEmailVerified && (
            <button
              className="button secondary"
              disabled={sendingVerification}
              onClick={() => void resendVerification()}
              type="button"
            >
              {sendingVerification ? "Sending…" : "Verify email"}
            </button>
          )}
        </div>
      )}
      {notice && (
        <p className="save-state">
          <Check aria-hidden="true" size={16} /> {notice}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {loading ? (
        <p className="identity-empty">Loading connected accounts…</p>
      ) : providers.length === 0 && identities.length === 0 ? (
        <p className="identity-empty">
          Social login isn&rsquo;t enabled on this deployment.
        </p>
      ) : (
        <ul className="identity-list">
          {identities.map((identity) => (
            <li className="identity-row" key={identity.provider}>
              <div className="identity-meta">
                <span className="identity-provider">
                  {oauthProviderName(identity.provider)}
                </span>
                <span className="identity-detail">
                  {identity.email || identity.displayName || "Connected"}
                </span>
              </div>
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => void disconnect(identity.provider)}
                type="button"
              >
                {busyProvider === identity.provider ? (
                  <LoaderCircle aria-hidden="true" className="spin" size={16} />
                ) : (
                  <Trash2 aria-hidden="true" size={16} />
                )}
                Disconnect
              </button>
            </li>
          ))}
          {connectable.map((provider) => (
            <li className="identity-row" key={provider}>
              <div className="identity-meta">
                <span className="identity-provider">
                  {oauthProviderName(provider)}
                </span>
                <span className="identity-detail">Not connected</span>
              </div>
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => connect(provider)}
                type="button"
              >
                {busyProvider === provider ? (
                  <LoaderCircle aria-hidden="true" className="spin" size={16} />
                ) : (
                  <Link2 aria-hidden="true" size={16} />
                )}
                Connect
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function NamespaceSettings() {
  const [namespace, setNamespace] = useState<Namespace>();
  const [input, setInput] = useState<NamespaceIdentityInput>({
    displayName: "",
    bio: "",
    avatarURL: "",
    isPublic: true,
  });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api
      .getNamespace()
      .then((value) => {
        if (active) {
          setNamespace(value);
          setInput({
            displayName: value.displayName,
            bio: value.bio ?? "",
            avatarURL: value.avatarURL ?? "",
            isPublic: value.isPublic,
          });
        }
      })
      .catch((requestError) => {
        if (active) setError(messageFromError(requestError));
      });
    return () => {
      active = false;
    };
  }, []);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      const updated = await api.saveNamespace(input);
      setNamespace(updated);
      setSaved(true);
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setSaving(false);
    }
  }
  if (!namespace && !error) return <LoadingPage />;
  if (!namespace)
    return <StatePage title="Could not load your namespace" detail={error} />;
  return (
    <main className="settings-page">
      <div className="page-heading compact">
        <p className="eyebrow">Profile and sharing</p>
        <h1>@{namespace.slug}</h1>
        <p>
          Your username is permanent. Keep the profile current and choose
          whether its public records can be discovered at this route.
        </p>
      </div>
      <form className="profile-form" onSubmit={save}>
        <label>
          Display name
          <input
            maxLength={80}
            onChange={(event) =>
              setInput({ ...input, displayName: event.target.value })
            }
            required
            value={input.displayName}
          />
        </label>
        <label>
          Short bio
          <textarea
            maxLength={500}
            onChange={(event) =>
              setInput({ ...input, bio: event.target.value })
            }
            placeholder="A few words about you or your application."
            rows={3}
            value={input.bio}
          />
        </label>
        <label>
          Avatar URL
          <input
            inputMode="url"
            onChange={(event) =>
              setInput({ ...input, avatarURL: event.target.value })
            }
            placeholder="https://"
            type="url"
            value={input.avatarURL}
          />
        </label>
        <label className="switch-row">
          <input
            checked={input.isPublic}
            onChange={(event) =>
              setInput({ ...input, isPublic: event.target.checked })
            }
            type="checkbox"
          />
          <span>
            <strong>Publish this profile</strong>
            <small>
              When disabled, this profile and its public records stay hidden.
            </small>
          </span>
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          {saved && (
            <p className="save-state">
              <Check aria-hidden="true" size={16} /> Saved
            </p>
          )}
          <button className="button primary" disabled={saving} type="submit">
            {saving ? (
              <LoaderCircle aria-hidden="true" className="spin" size={17} />
            ) : (
              <Save aria-hidden="true" size={17} />
            )}{" "}
            Save namespace
          </button>
        </div>
      </form>
      <ConnectedAccountsSection />
    </main>
  );
}

// AccountSettings is the /app/namespace view for an admin who has no personal
// namespace: it drops the profile form but keeps Connected accounts reachable so
// password admins can still link and unlink social providers.
function AccountSettings() {
  return (
    <main className="settings-page">
      <div className="page-heading compact">
        <p className="eyebrow">Account</p>
        <h1>Settings</h1>
        <p>Manage how you sign in to this deployment.</p>
      </div>
      <ConnectedAccountsSection />
    </main>
  );
}

type DemoStep = {
  key: "config" | "skip" | "metrics" | "chores";
  label: string;
  type: string;
  slug: string;
  pain: string;
  answer: string;
  takeaway: string;
};

const demoSteps: DemoStep[] = [
  {
    key: "config",
    label: "App config",
    type: "config",
    slug: "release",
    pain: "Where does my app read its settings?",
    answer:
      "From one public JSON endpoint. Update settings on the server and every client gets them live — no .env gymnastics or frontend redeploys.",
    takeaway: "Served straight from m-stash with zero database wiring.",
  },
  {
    key: "skip",
    label: "What you skip",
    type: "catalog",
    slug: "what-you-get",
    pain: "What do I still have to build myself?",
    answer:
      "Just your frontend UI and product experience. m-stash already owns sign-up, login, private per-user data, public buckets, and MongoDB.",
    takeaway: "You ship the product. The server enforces identity and ownership.",
  },
  {
    key: "metrics",
    label: "By the numbers",
    type: "metrics",
    slug: "outcomes",
    pain: "So what's the actual payoff?",
    answer:
      "Working auth and private user data in ~12 minutes — with zero security rules to write, zero backend files to maintain, and zero DB credentials in the browser.",
    takeaway: "Self-hostable with direct MongoDB access whenever you outgrow it.",
  },
  {
    key: "chores",
    label: "Chores gone",
    type: "leaderboard",
    slug: "chores-eliminated",
    pain: "What am I no longer on the hook to maintain?",
    answer:
      "The risky auth and isolation plumbing that breaks silently when AI-generated code gets it slightly wrong:",
    takeaway: "All four stay enforced on the server for every request.",
  },
];

function LiveDemoAnswerVisual({
  stepKey,
  payload,
}: {
  stepKey: DemoStep["key"];
  payload?: Record<string, unknown>;
}) {
  if (!payload) return null;

  if (stepKey === "config") {
    const rows = [
      { label: "Product", value: String(payload.product ?? "m-stash") },
      { label: "Database", value: String(payload.database ?? "MongoDB, behind the API") },
      {
        label: "Wiring required",
        value: payload.wiringRequired === false ? "None" : String(payload.wiringRequired ?? "None"),
      },
      {
        label: "Security rules",
        value:
          payload.securityRulesRequired === false
            ? "None"
            : String(payload.securityRulesRequired ?? "None"),
      },
    ];
    return (
      <div className="live-demo-kv-grid">
        {rows.map((row) => (
          <div className="live-demo-kv" key={row.label}>
            <span>{row.label}</span>
            <strong>{row.value}</strong>
          </div>
        ))}
      </div>
    );
  }

  if (stepKey === "skip") {
    const youBuild =
      typeof payload.youBuild === "string"
        ? payload.youBuild
        : "Only your frontend UI and product experience.";
    const items = Array.isArray(payload.items)
      ? (payload.items as Array<{ name?: string; detail?: string }>)
      : [];
    return (
      <div className="live-demo-split">
        <div className="live-demo-you-build">
          <span className="live-demo-pill live-demo-pill-you">You build</span>
          <strong>{youBuild}</strong>
        </div>
        {items.length > 0 && (
          <div className="live-demo-handled">
            <span className="live-demo-pill live-demo-pill-stash">
              m-stash already handles
            </span>
            <ul className="live-demo-checklist">
              {items.map((item, idx) => (
                <li key={item.name ?? idx}>
                  <Check aria-hidden="true" size={15} />
                  <div>
                    <strong>{item.name}</strong>
                    {item.detail ? <span> — {item.detail}</span> : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  }

  if (stepKey === "metrics") {
    const stats = [
      {
        value: String(payload.timeToFirstAuth ?? "~12 min"),
        label: "Time to first auth",
      },
      {
        value: String(payload.securityRulesWritten ?? 0),
        label: "Security rules written",
      },
      {
        value: String(payload.databaseCredentialsInBrowser ?? 0),
        label: "DB creds in browser",
      },
      {
        value: String(payload.backendFilesYouMaintain ?? 0),
        label: "Backend files to maintain",
      },
    ];
    return (
      <div className="live-demo-stats">
        {stats.map((stat) => (
          <div className="live-demo-stat" key={stat.label}>
            <strong>{stat.value}</strong>
            <span>{stat.label}</span>
          </div>
        ))}
      </div>
    );
  }

  if (stepKey === "chores") {
    const entries = Array.isArray(payload.entries)
      ? (payload.entries as Array<{ rank?: number; chore?: string }>)
      : [];
    if (entries.length === 0) return null;
    return (
      <ol className="live-demo-chores">
        {entries.map((entry, idx) => (
          <li key={entry.rank ?? idx}>
            <span className="live-demo-chore-rank">#{entry.rank ?? idx + 1}</span>
            <span className="live-demo-chore-text">{entry.chore}</span>
            <span className="live-demo-chore-badge">Off your plate</span>
          </li>
        ))}
      </ol>
    );
  }

  return null;
}

function LiveApiDemo() {
  const [activeKey, setActiveKey] = useState<DemoStep["key"]>(demoSteps[0].key);
  const [runState, setRunState] = useState<"idle" | "loading" | "error">(
    "idle",
  );
  const [errorText, setErrorText] = useState("");
  const [results, setResults] = useState<
    Record<string, { payload: Record<string, unknown>; elapsed: number }>
  >({});

  const active = demoSteps.find((step) => step.key === activeKey) ?? demoSteps[0];
  const result = results[active.key];
  const activeIndex = demoSteps.findIndex((step) => step.key === active.key);
  const nextStep = demoSteps[activeIndex + 1];
  const [copied, setCopied] = useState(false);

  async function copyCurl() {
    const url = `${window.location.origin}/v1/public/shared/resources/${active.type}/${active.slug}`;
    const command = `curl ${url} -H "X-M-Stash-App: ${api.publishableKey()}"`;
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  async function runStep(step: DemoStep) {
    setRunState("loading");
    setErrorText("");
    const started = performance.now();
    try {
      const resource = await api.getPublicSharedResource(step.type, step.slug);
      setResults((current) => ({
        ...current,
        [step.key]: {
          payload: resource.data ?? {},
          elapsed: Math.max(1, Math.round(performance.now() - started)),
        },
      }));
      setRunState("idle");
    } catch (requestError) {
      setErrorText(messageFromError(requestError));
      setRunState("error");
    }
  }

  useEffect(() => {
    if (!results[active.key]) {
      void runStep(active);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active.key]);

  function selectStep(key: DemoStep["key"]) {
    setActiveKey(key);
    setErrorText("");
  }

  return (
    <section className="live-demo" aria-labelledby="live-demo-title">
      <div className="live-demo-head">
        <p className="eyebrow">
          <Code2 aria-hidden="true" size={15} /> See for yourself
        </p>
        <h2 id="live-demo-title">Run the pitch. One real call at a time.</h2>
        <p>
          No account, no keys, no setup. Every tab answers a question builders
          actually ask — backed by a real live call to the m-stash API.
        </p>
      </div>
      <div className="live-demo-steps" role="tablist" aria-label="Demo steps">
        {demoSteps.map((step, index) => (
          <button
            aria-selected={step.key === active.key}
            className={
              step.key === active.key
                ? "live-demo-step active"
                : results[step.key]
                  ? "live-demo-step done"
                  : "live-demo-step"
            }
            key={step.key}
            onClick={() => selectStep(step.key)}
            role="tab"
            type="button"
          >
            <span className="live-demo-step-index">
              {results[step.key] ? (
                <Check aria-hidden="true" size={12} />
              ) : (
                index + 1
              )}
            </span>
            {step.label}
          </button>
        ))}
      </div>

      <div className="live-demo-card">
        <p className="live-demo-pain">{active.pain}</p>
        <p className="live-demo-answer">{active.answer}</p>
        <LiveDemoAnswerVisual stepKey={active.key} payload={result?.payload} />
      </div>

      <div className="live-demo-terminal">
        <div className="live-demo-bar">
          <span className="live-demo-dot" />
          <span className="live-demo-dot" />
          <span className="live-demo-dot" />
          <code>
            GET /v1/public/shared/resources/{active.type}/{active.slug}
          </code>
          {result && runState === "idle" && (
            <span className="live-demo-latency">
              200 OK · {result.elapsed} ms
            </span>
          )}
          <button
            aria-label="Copy as cURL"
            className="live-demo-copy"
            onClick={() => void copyCurl()}
            title={copied ? "Copied" : "Copy as cURL"}
            type="button"
          >
            {copied ? (
              <Check aria-hidden="true" size={13} />
            ) : (
              <Copy aria-hidden="true" size={13} />
            )}
            {copied ? "Copied" : "cURL"}
          </button>
        </div>
        <div className="live-demo-body">
          {runState === "loading" && (
            <p className="live-demo-hint">
              <LoaderCircle aria-hidden="true" className="spin" size={15} />{" "}
              calling the live API…
            </p>
          )}
          {runState === "error" && (
            <p className="live-demo-error">{errorText}</p>
          )}
          {runState === "idle" && result && (
            <pre>
              <code>{JSON.stringify(result.payload, null, 2)}</code>
            </pre>
          )}
        </div>
      </div>

      <p className="live-demo-value">
        <ArrowUpRight aria-hidden="true" size={15} /> {active.takeaway}
      </p>

      <div className="live-demo-actions">
        <button
          className="button primary"
          disabled={runState === "loading"}
          onClick={() => void runStep(active)}
          type="button"
        >
          <Code2 aria-hidden="true" size={17} />{" "}
          {result ? "Re-run live call" : "Run the request"}
        </button>
        {nextStep && (
          <button
            className="button secondary"
            onClick={() => selectStep(nextStep.key)}
            type="button"
          >
            Next: {nextStep.label} <ChevronRight aria-hidden="true" size={16} />
          </button>
        )}
        {!nextStep && (
          <p className="live-demo-realize">
            That’s the whole move — the server owns the data, your app just asks.
          </p>
        )}
      </div>
    </section>
  );
}

function useVibeAvailable() {
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    void fetch("/.well-known/m-stash.json")
      .then((response) => response.json())
      .then((manifest) => {
        if (active)
          setAvailable(Boolean(manifest?.capabilities?.vibe?.enabled));
      })
      .catch(() => {
        if (active) setAvailable(false);
      });
    return () => {
      active = false;
    };
  }, []);
  return available;
}

const vibeExamples = [
  "a site for my guitar and vinyl shop with in-store gigs and customer wishlists",
  "a co-op game with save slots and a public leaderboard",
  "a recipe app where users keep private recipes and publish some",
];

function expiresLabel(expiresAt: string) {
  const remaining = new Date(expiresAt).getTime() - Date.now();
  if (remaining <= 0) return "Expired";
  const hours = Math.round(remaining / 3_600_000);
  if (hours < 1) return "Expires in under an hour";
  if (hours < 48) return `Expires in ${hours} hour${hours === 1 ? "" : "s"}`;
  return `Expires in ${Math.round(hours / 24)} days`;
}

// Owner credentials are returned only once (on the POST create response), so we
// persist them per share id. A reload or deep link reads them back from here.
function vibeOwnerStorageKey(shareId: string) {
  return `m-stash-vibe-owner:${shareId}`;
}

function loadVibeOwner(shareId: string): VibeOwner | null {
  try {
    const raw = localStorage.getItem(vibeOwnerStorageKey(shareId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<VibeOwner>;
    if (typeof parsed?.email === "string" && typeof parsed?.password === "string") {
      return { email: parsed.email, password: parsed.password };
    }
    return null;
  } catch {
    return null;
  }
}

function saveVibeOwner(shareId: string, owner: VibeOwner) {
  try {
    localStorage.setItem(vibeOwnerStorageKey(shareId), JSON.stringify(owner));
  } catch {
    // Storage is best-effort; the credentials still live in component state.
  }
}

// A fixed set of accent palettes drives the result theme via a CSS variable.
const vibeAccentNames = new Set([
  "teal",
  "indigo",
  "rose",
  "amber",
  "emerald",
  "slate",
]);

function vibeAccentClass(accent: string) {
  return vibeAccentNames.has(accent)
    ? `vibe-accent-${accent}`
    : "vibe-accent-teal";
}

// storefrontHost renders a live URL as a friendly "address bar" label.
function storefrontHost(rawUrl: string) {
  try {
    const parsed = new URL(rawUrl, window.location.origin);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return parsed.host + path;
  } catch {
    return rawUrl;
  }
}

// The embedded starter reads a `#owner=<emailEnc>:<passwordEnc>` fragment to
// offer one-click owner sign-in. The fragment never reaches the server. The
// preview is same-origin, so collapse it to a relative path first: an https page
// can then never try to frame an http:// URL a misconfigured proxy stamped.
function vibePreviewSrc(previewUrl: string, owner: VibeOwner | null) {
  const src = toSameOriginPath(previewUrl);
  if (!owner) return src;
  const email = encodeURIComponent(owner.email);
  const password = encodeURIComponent(owner.password);
  return `${src}#owner=${email}:${password}`;
}

function sectionAudienceLabel(audience: VibeSection["audience"]) {
  if (audience === "owner") return "Owner";
  if (audience === "member-public") return "Member · public";
  return "Member";
}

function VibeCopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="vibe-cred-row">
      <span className="vibe-cred-label">{label}</span>
      <div className="vibe-cred-value">
        <code title={value}>{value}</code>
        <button
          aria-label={copied ? `${label} copied` : `Copy ${label.toLowerCase()}`}
          className="icon-button"
          onClick={() => void copy()}
          title={copied ? "Copied" : `Copy ${label.toLowerCase()}`}
          type="button"
        >
          {copied ? (
            <Check aria-hidden="true" size={15} />
          ) : (
            <Copy aria-hidden="true" size={15} />
          )}
        </button>
      </div>
    </div>
  );
}

function VibeOwnerCard({ owner, claimed = false }: { owner: VibeOwner | null; claimed?: boolean }) {
  return (
    <div className="vibe-owner-card">
      <span className="vibe-owner-badge">
        <ShieldCheck aria-hidden="true" size={14} /> Owner access
      </span>
      {owner ? (
        <>
          <p className="vibe-owner-lede">
            This is your owner sign-in — shown once. Copy it somewhere safe.
          </p>
          <VibeCopyField label="Email" value={owner.email} />
          <VibeCopyField label="Password" value={owner.password} />
        </>
      ) : (
        <p className="vibe-owner-lede">
          {claimed ? (
            <>
              Set or reset the owner sign-in anytime under <strong>Owner login</strong>{" "}
              in the <Link to="/console">console</Link>.
            </>
          ) : (
            "Your one-time owner sign-in isn’t stored on this device. The app is still live — keep it to set your own owner login, or start a fresh idea for new owner keys."
          )}
        </p>
      )}
    </div>
  );
}

function VibeBrowserFrame({
  title,
  src,
  displayUrl,
  iframeRef,
}: {
  title: string;
  src: string;
  displayUrl: string;
  iframeRef?: Ref<HTMLIFrameElement>;
}) {
  return (
    <div className="vibe-browser">
      <div className="vibe-browser-bar">
        <span aria-hidden="true" className="vibe-browser-dots">
          <i />
          <i />
          <i />
        </span>
        <span className="vibe-browser-url">
          <Globe2 aria-hidden="true" size={13} /> {storefrontHost(displayUrl)}
        </span>
        <a
          aria-label="Open the storefront in a new tab"
          className="icon-button vibe-browser-open"
          href={src}
          rel="noreferrer"
          target="_blank"
          title="Open in a new tab"
        >
          <ExternalLink aria-hidden="true" size={14} />
        </a>
      </div>
      <iframe
        className="vibe-browser-view"
        loading="lazy"
        ref={iframeRef}
        sandbox="allow-scripts allow-forms allow-popups"
        src={src}
        title={title}
      />
    </div>
  );
}

function VibeSpecSections({ spec }: { spec: VibeSpec }) {
  return (
    <div className="vibe-spec-sections">
      {spec.sections.map((section, index) => (
        <article className="vibe-spec-card" key={`${section.type}-${index}`}>
          <div className="vibe-spec-card-head">
            <strong>{section.title}</strong>
            <div className="vibe-spec-badges">
              <span className="vibe-badge">
                {sectionAudienceLabel(section.audience)}
              </span>
              <span className="vibe-badge">{section.view}</span>
            </div>
          </div>
          <code className="vibe-spec-type">{section.type}</code>
          <ul className="vibe-field-list">
            {section.fields.map((field) => (
              <li key={field.key}>
                <span className="vibe-field-label">{field.label}</span>
                <span className="vibe-field-kind">{field.kind}</span>
                {field.options && field.options.length > 0 && (
                  <span className="vibe-field-options">
                    {field.options.join(" · ")}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </article>
      ))}
    </div>
  );
}

function VibeSnippetList({ snippets }: { snippets: VibeSnippet[] }) {
  if (snippets.length === 0) return null;
  return (
    <div className="vibe-block">
      <h2>Copy-paste it</h2>
      {snippets.map((snippet, index) => (
        <CopyableSnippet
          code={snippet.code}
          description={snippet.language}
          key={index}
          title={snippet.title}
        />
      ))}
    </div>
  );
}

function VibeUnderTheHood({
  spec,
  snippets,
  onClose,
}: {
  spec: VibeSpec;
  snippets: VibeSnippet[];
  onClose: () => void;
}) {
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="drawer-overlay" onClick={onClose}>
      <aside
        aria-label="Under the hood"
        className="drawer"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
      >
        <div className="drawer-head">
          <div>
            <span className="sandbox-eyebrow">
              <Code2 aria-hidden="true" size={13} /> Under the hood
            </span>
            <h2>{spec.name}</h2>
          </div>
          <button
            className="icon-button"
            onClick={onClose}
            title="Close"
            type="button"
          >
            <X aria-hidden="true" size={18} />
          </button>
        </div>
        <div className="drawer-body">
          {spec.source === "blueprint" && (
            <p className="drawer-note">
              The AI model is resting, so this spec comes from m-stash’s built-in
              blueprints. Same real API, same rules.
            </p>
          )}
          <p className="drawer-summary">{spec.tagline}</p>
          <section className="drawer-section">
            <h3>
              <Database aria-hidden="true" size={15} /> App spec
            </h3>
            <VibeSpecSections spec={spec} />
          </section>
          {snippets.length > 0 && (
            <section className="drawer-section">
              <h3>
                <Code2 aria-hidden="true" size={15} /> Copy-paste it
              </h3>
              {snippets.map((snippet, index) => (
                <CopyableSnippet
                  code={snippet.code}
                  description={snippet.language}
                  key={index}
                  title={snippet.title}
                />
              ))}
            </section>
          )}
        </div>
        <div className="drawer-foot">
          <a
            className="button primary"
            href="https://github.com/ranfysvalle02/m-stash/blob/main/quick.md"
            rel="noreferrer"
            target="_blank"
          >
            <ArrowUpRight aria-hidden="true" size={17} /> Build it for real
          </a>
          <span className="drawer-expiry">
            <Clock aria-hidden="true" size={13} /> Temporary sandbox
          </span>
        </div>
      </aside>
    </div>
  );
}

// useBuilderSignupOpen reports whether visitors can create a builder account
// here (null while loading), so "keep this app" copy never promises a signup
// the deployment doesn't offer.
function useBuilderSignupOpen() {
  const [open, setOpen] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    api
      .getServiceManifest()
      .then((caps) => {
        if (active) setOpen(caps.builderSignup);
      })
      .catch(() => {
        if (active) setOpen(null);
      });
    return () => {
      active = false;
    };
  }, []);
  return open;
}

function VibeKeepCard({
  publishableKey,
  claimToken,
  claimed,
  appName,
  expiresAt,
}: {
  publishableKey: string | null;
  claimToken: string | null;
  claimed: boolean;
  appName: string;
  expiresAt?: string;
}) {
  const signupOpen = useBuilderSignupOpen();
  const [linkCopied, setLinkCopied] = useState(false);
  if (claimed) {
    return (
      <div className="vibe-keep-card claimed">
        <span className="vibe-owner-badge">
          <Check aria-hidden="true" size={14} /> Kept
        </span>
        <p className="vibe-owner-lede">
          This app lives in a builder console now — it no longer expires.{" "}
          <Link to="/console">Open the console</Link>
        </p>
      </div>
    );
  }
  if (!publishableKey || !claimToken) {
    return (
      <div className="vibe-keep-card">
        <span className="vibe-owner-badge">
          <Sparkles aria-hidden="true" size={14} /> Keep this app
        </span>
        <p className="vibe-owner-lede">
          Keeping needs this sandbox's one-time claim token, which only the
          device that built it has. Open this page there and use{" "}
          <strong>Keep on another device</strong> to send yourself a link.
        </p>
      </div>
    );
  }
  async function copyKeepLink() {
    if (!publishableKey || !claimToken) return;
    try {
      await navigator.clipboard.writeText(keepAnywhereLink(publishableKey, claimToken, appName));
      setLinkCopied(true);
      window.setTimeout(() => setLinkCopied(false), 1800);
    } catch {
      setLinkCopied(false);
    }
  }
  return (
    <div className="vibe-keep-card">
      <span className="vibe-owner-badge">
        <Sparkles aria-hidden="true" size={14} /> Keep this app
      </span>
      <p className="vibe-owner-lede">
        {signupOpen === false
          ? "Move this exact app into your builder account — same key, all data kept. It stops expiring the moment you do."
          : "Keep this exact app in a free builder account — same key, all data kept. It stops expiring the moment you do."}
        {expiresAt && <> Otherwise it {expiresLabel(expiresAt).toLowerCase()}.</>}
      </p>
      <Link className="button primary full-width" to={keepPath(publishableKey, appName)}>
        Keep this app <ArrowUpRight aria-hidden="true" size={16} />
      </Link>
      <button className="text-button vibe-keep-link" onClick={() => void copyKeepLink()} type="button">
        {linkCopied ? <Check aria-hidden="true" size={14} /> : <Link2 aria-hidden="true" size={14} />}{" "}
        {linkCopied ? "Keep link copied — open it on any device" : "Keep on another device"}
      </button>
      {signupOpen === false && (
        <p className="vibe-keep-note">New builder accounts here are created by the deployment's operator.</p>
      )}
    </div>
  );
}

// VibeSkillActions gives a one-click way to hand this exact app to a coding
// agent: copy the tailored SKILL.md to the clipboard or download it as a file.
// It carries only the publishable key and section shapes — never a secret.
function VibeSkillActions({ skillUrl }: { skillUrl?: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!skillUrl) {
    return null;
  }
  // Same-origin: fetch and download against a relative path so a proxy scheme
  // mismatch never trips Mixed Content or the console's connect-src 'self' CSP.
  const skillPath = toSameOriginPath(skillUrl);
  const downloadHref = skillPath + (skillPath.includes("?") ? "&" : "?") + "download=1";
  async function copySkill() {
    setFailed(false);
    try {
      const res = await fetch(skillPath, { credentials: "omit" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      await navigator.clipboard.writeText(await res.text());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setFailed(true);
      window.setTimeout(() => setFailed(false), 2400);
    }
  }
  return (
    <div className="vibe-skill-actions">
      <button
        className="button secondary full-width"
        onClick={() => void copySkill()}
        type="button"
      >
        {copied ? (
          <Check aria-hidden="true" size={16} />
        ) : (
          <Copy aria-hidden="true" size={16} />
        )}{" "}
        {copied
          ? "SKILL.md copied"
          : failed
            ? "Copy failed — retry"
            : "Copy agent skill"}
      </button>
      <a className="button secondary full-width" download href={downloadHref}>
        <Download aria-hidden="true" size={16} /> Download SKILL.md
      </a>
      <p className="vibe-skill-hint">
        Drop <code>SKILL.md</code> into <code>.cursor/skills/</code> (or{" "}
        <code>.claude/skills/</code>) so Cursor, Claude Code, or Codex build on
        this app instantly.
      </p>
    </div>
  );
}

function VibeSidePanel({
  spec,
  share,
  owner,
  snippets,
  publishableKey,
  claimToken,
  events,
}: {
  spec: VibeSpec;
  share: VibeShare;
  owner: VibeOwner | null;
  snippets: VibeSnippet[];
  publishableKey: string | null;
  claimToken: string | null;
  events: VibeApiEvent[];
}) {
  const claimed = share.claimed ?? false;
  const [copied, setCopied] = useState(false);
  const [hoodOpen, setHoodOpen] = useState(false);
  // Keep the copyable link absolute, but upgrade a same-host http:// link a
  // misconfigured proxy may have stamped to this document's own origin.
  const shareLink = share.url
    ? normalizeSameOriginUrl(share.url)
    : window.location.href;

  async function copyShareLink() {
    try {
      await navigator.clipboard.writeText(shareLink);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  return (
    <aside className="vibe-live-side">
      <VibeKeepCard
        appName={spec.name}
        claimToken={claimToken}
        claimed={claimed}
        expiresAt={share.expiresAt}
        publishableKey={publishableKey}
      />
      <Wiretap events={events} />
      <VibeOwnerCard claimed={claimed} owner={owner} />

      <div className="vibe-side-actions">
        <a className="button primary full-width" download href={toSameOriginPath(share.zipUrl)}>
          <Download aria-hidden="true" size={16} /> Download starter
        </a>
        <button
          className="button secondary full-width"
          onClick={() => void copyShareLink()}
          type="button"
        >
          {copied ? (
            <Check aria-hidden="true" size={16} />
          ) : (
            <Link2 aria-hidden="true" size={16} />
          )}{" "}
          {copied ? "Link copied" : "Copy share link"}
        </button>
        <button
          className="button secondary full-width"
          onClick={() => setHoodOpen(true)}
          type="button"
        >
          <Code2 aria-hidden="true" size={16} /> Under the hood
        </button>
        <VibeSkillActions skillUrl={share.skillUrl} />
      </div>

      {!claimed && (
        <div className="vibe-side-meta">
          <span className="vibe-expiry">
            <Clock aria-hidden="true" size={14} /> {expiresLabel(share.expiresAt)}
          </span>
          <p className="vibe-side-note">
            This sandbox is temporary — it clears itself when the timer runs out.
          </p>
        </div>
      )}

      {hoodOpen && (
        <VibeUnderTheHood
          onClose={() => setHoodOpen(false)}
          snippets={snippets}
          spec={spec}
        />
      )}
    </aside>
  );
}

// VibeRefineBar turns the live app into a conversation: describe a change and
// the lab rebuilds it as a fresh sandbox through the same validated pipeline.
function VibeRefineBar({
  onRefine,
  refinements,
  claimed,
}: {
  onRefine: (instruction: string) => Promise<boolean>;
  refinements: string[];
  claimed: boolean;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const instruction = text.trim();
    if (!instruction || busy) return;
    setBusy(true);
    const applied = await onRefine(instruction);
    setBusy(false);
    if (applied) setText("");
  }
  return (
    <div className="vibe-refine">
      <form className="vibe-refine-form" onSubmit={(event) => void submit(event)}>
        <Wand2 aria-hidden="true" size={16} />
        <input
          aria-label="Describe a change"
          disabled={busy}
          maxLength={250}
          onChange={(event) => setText(event.target.value)}
          placeholder="Change it — e.g. “add reviews with a 1-5 rating” or “make bookings a timeline”"
          value={text}
        />
        <button className="button primary" disabled={busy || !text.trim()} type="submit">
          {busy ? (
            <LoaderCircle aria-hidden="true" className="spin" size={15} />
          ) : (
            <Sparkles aria-hidden="true" size={15} />
          )}{" "}
          {busy ? "Rebuilding…" : "Refine"}
        </button>
      </form>
      {claimed && (
        <p className="vibe-refine-note">
          Each change builds a fresh sandbox — the app you kept stays exactly as it is.
        </p>
      )}
      {refinements.length > 0 && (
        <ol className="vibe-refine-history" aria-label="Changes so far">
          {refinements.map((step, index) => (
            <li key={`${index}-${step}`}>{step}</li>
          ))}
        </ol>
      )}
    </div>
  );
}

function VibeStorefront({
  spec,
  share,
  owner,
  snippets,
  publishableKey,
  claimToken,
  onNewIdea,
  onRefine,
  refinements,
  refineError,
}: {
  spec: VibeSpec;
  share: VibeShare;
  owner: VibeOwner | null;
  snippets: VibeSnippet[];
  publishableKey: string | null;
  claimToken: string | null;
  onNewIdea: () => void;
  onRefine?: (instruction: string) => Promise<boolean>;
  refinements: string[];
  refineError: string;
}) {
  const previewUrl = share.previewUrl ?? "";
  const liveOwner = usableSandboxOwner(owner, share.claimed ?? false);
  const previewSrc = vibePreviewSrc(previewUrl, liveOwner);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const { persona, setPersona, events, handles } = useVibePreviewBridge(iframeRef, true);

  return (
    <section className={`vibe-live ${vibeAccentClass(spec.accent)}`}>
      <header className="vibe-live-head">
        <div className="vibe-live-title">
          <span className="sandbox-eyebrow">
            <Sparkles aria-hidden="true" size={13} /> Live app
          </span>
          <h1>{spec.name}</h1>
          <p>{spec.tagline}</p>
        </div>
        <button className="button secondary" onClick={onNewIdea} type="button">
          <PenLine aria-hidden="true" size={15} /> New idea
        </button>
      </header>

      {onRefine && (
        <VibeRefineBar claimed={share.claimed ?? false} onRefine={onRefine} refinements={refinements} />
      )}
      {refineError && (
        <p className="form-error" role="alert">
          {refineError}
        </p>
      )}

      <div className="vibe-live-grid">
        <div className="vibe-live-main">
          <PersonaBar handles={handles} onSelect={setPersona} persona={persona} />
          <VibeBrowserFrame
            displayUrl={previewUrl}
            iframeRef={iframeRef}
            src={previewSrc}
            title={spec.name}
          />
        </div>
        <VibeSidePanel
          claimToken={claimToken}
          events={events}
          owner={liveOwner}
          publishableKey={publishableKey}
          share={share}
          snippets={snippets}
          spec={spec}
        />
      </div>
    </section>
  );
}

function VibeCapacity({
  spec,
  share,
  snippets,
  onNewIdea,
}: {
  spec: VibeSpec;
  share: VibeShare;
  snippets: VibeSnippet[];
  onNewIdea: () => void;
}) {
  return (
    <section className={`vibe-live vibe-capacity ${vibeAccentClass(spec.accent)}`}>
      <header className="vibe-live-head">
        <div className="vibe-live-title">
          <span className="sandbox-eyebrow">
            <Sparkles aria-hidden="true" size={13} /> Blueprint ready
          </span>
          <h1>{spec.name}</h1>
          <p>{spec.tagline}</p>
        </div>
        <button className="button secondary" onClick={onNewIdea} type="button">
          <PenLine aria-hidden="true" size={15} /> New idea
        </button>
      </header>

      <div className="vibe-capacity-notice">
        <Clock aria-hidden="true" size={18} />
        <div>
          <strong>The live playground is at capacity right now.</strong>
          <p>
            Here’s your blueprint, and the download still works — open{" "}
            <code>index.html</code> after you drop in your own publishable key.
          </p>
        </div>
      </div>

      <div className="vibe-capacity-actions">
        <a className="button primary" download href={toSameOriginPath(share.zipUrl)}>
          <Download aria-hidden="true" size={16} /> Download starter
        </a>
        <span className="vibe-expiry">
          <Clock aria-hidden="true" size={14} /> {expiresLabel(share.expiresAt)}
        </span>
      </div>

      <VibeSkillActions skillUrl={share.skillUrl} />

      <div className="vibe-block vibe-spec-summary">
        <h2>App spec</h2>
        <VibeSpecSections spec={spec} />
      </div>
      <VibeSnippetList snippets={snippets} />
    </section>
  );
}

function VibePage() {
  const { shareId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const available = useVibeAvailable();
  const [recipes, setRecipes] = useState<VibeRecipeMeta[]>([]);
  const [aiEnabled, setAiEnabled] = useState(false);
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const autoLaunchedRef = useRef(false);
  const ideaRef = useRef<HTMLTextAreaElement>(null);
  const [idea, setIdea] = useState("");
  // A deep link (/vibe/:shareId) starts in the loading state so the effect only
  // kicks off the fetch — no synchronous setState inside the effect.
  const [state, setState] = useState<"idle" | "loading" | "done" | "error">(
    shareId ? "loading" : "idle",
  );
  const [spec, setSpec] = useState<VibeSpec | null>(null);
  const [share, setShare] = useState<VibeShare | null>(null);
  const [snippets, setSnippets] = useState<VibeSnippet[]>([]);
  const [owner, setOwner] = useState<VibeOwner | null>(null);
  const [publishableKey, setPublishableKey] = useState<string | null>(null);
  const [claimToken, setClaimToken] = useState<string | null>(null);
  const [errorText, setErrorText] = useState("");
  const [loadedShareId, setLoadedShareId] = useState<string | null>(null);
  const [refinements, setRefinements] = useState<string[]>([]);
  const [refineError, setRefineError] = useState("");

  useEffect(() => {
    if (!shareId || shareId === loadedShareId) return;
    let active = true;
    api
      .getVibeShare(shareId)
      .then((result) => {
        if (!active) return;
        setSpec(result.spec);
        setShare(result.share ?? null);
        setSnippets(result.snippets ?? []);
        setIdea(result.idea ?? "");
        setRefinements(result.refinements ?? []);
        setRefineError("");
        setPublishableKey(result.publishableKey ?? null);
        // The claim token is never returned on GET either; read back the once-shown
        // copy the create response saved on this device. Absent elsewhere, which is
        // fine — the sandbox can only be kept from the device that created it.
        setClaimToken(result.publishableKey ? loadClaimToken(result.publishableKey) : null);
        // Owner creds are never returned on GET. Read back the once-shown copy
        // the create response saved; absent on a fresh device, which is fine —
        // the storefront stays live and the visitor can sign in manually.
        setOwner(loadVibeOwner(shareId));
        setLoadedShareId(shareId);
        setState("done");
      })
      .catch((requestError) => {
        if (!active) return;
        setErrorText(messageFromError(requestError));
        setState("error");
      });
    return () => {
      active = false;
    };
  }, [shareId, loadedShareId]);
  usePageTitle(
    shareId && spec?.name ? `${spec.name} — backend sketched with m-stash` : undefined,
  );

  // Load the launchpad recipes and whether AI spec generation is configured.
  useEffect(() => {
    if (available !== true) return;
    let active = true;
    void Promise.all([
      api.listVibeRecipes().catch(() => [] as VibeRecipeMeta[]),
      api.getServiceManifest().catch(() => null),
    ]).then(([list, manifest]) => {
      if (!active) return;
      setRecipes(list);
      setAiEnabled(Boolean(manifest?.vibeAIEnabled));
    });
    return () => {
      active = false;
    };
  }, [available]);

  // runVibe drives both the recipe launch and the free-text idea paths through
  // one shared result-handling flow. Wrapped in useCallback so the auto-launch
  // effect can depend on a stable reference.
  // applyVibeResult adopts a freshly created (or refined) app as the page's
  // current one. Create and refine share it so both persist the one-time owner
  // login and claim token the same way.
  const applyVibeResult = useCallback(
    (result: VibeResult) => {
      setSpec(result.spec);
      setShare(result.share ?? null);
      setSnippets(result.snippets ?? []);
      setOwner(result.owner ?? null);
      setPublishableKey(result.publishableKey ?? null);
      setRefinements(result.refinements ?? []);
      setRefineError("");
      // The claim token arrives only once, on create — persist it per
      // publishable key so this device can later keep the sandbox as a live app.
      if (result.publishableKey && result.claim) {
        saveClaimToken(result.publishableKey, result.claim.token);
        setClaimToken(result.claim.token);
      } else {
        setClaimToken(null);
      }
      setState("done");
      if (result.share) {
        // Owner creds arrive only once, on create — persist them so a reload or
        // deep link on this device keeps one-click owner sign-in available.
        if (result.owner) saveVibeOwner(result.share.id, result.owner);
        setLoadedShareId(result.share.id);
        navigate(`/vibe/${result.share.id}`);
      }
    },
    [navigate],
  );

  const runVibe = useCallback(
    async (input: string | { recipe: string }, launchId?: string) => {
      if (launchId) setLaunchingId(launchId);
      setState("loading");
      setErrorText("");
      try {
        applyVibeResult(await api.vibe(input));
      } catch (requestError) {
        setErrorText(messageFromError(requestError));
        setState("error");
      } finally {
        setLaunchingId(null);
      }
    },
    [applyVibeResult],
  );

  // refineVibe keeps the current app on screen while the change is built, and
  // only swaps to the new app once it exists. Returns whether it was applied.
  async function refineVibe(instruction: string): Promise<boolean> {
    if (!share) return false;
    setRefineError("");
    try {
      applyVibeResult(await api.vibe({ idea: instruction, parent: share.id }));
      return true;
    } catch (requestError) {
      setRefineError(messageFromError(requestError));
      return false;
    }
  }

  // A ?recipe=<id> deep link (from the /discover strip) auto-launches once. A
  // ref guard — not state — avoids a synchronous setState inside the effect; a
  // successful launch navigates to /vibe/:id, which drops the query on its own.
  useEffect(() => {
    const recipeId = searchParams.get("recipe");
    if (!recipeId || shareId || autoLaunchedRef.current || available !== true) return;
    autoLaunchedRef.current = true;
    void runVibe({ recipe: recipeId }, recipeId);
  }, [searchParams, shareId, available, runVibe]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = idea.trim();
    if (!trimmed) return;
    await runVibe(trimmed);
  }

  // Remix drops a recipe's concrete idea into the composer, scrolls it into
  // view, and focuses it so a builder can tweak before generating. We use
  // remixIdea (keyword-rich) over the poetic tagline so a no-model-key remix
  // still maps back to the same blueprint.
  function remixRecipe(recipe: VibeRecipeMeta) {
    setIdea(recipe.remixIdea || recipe.tagline || recipe.name);
    requestAnimationFrame(() => {
      ideaRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      ideaRef.current?.focus();
    });
  }

  function newIdea() {
    setSpec(null);
    setShare(null);
    setSnippets([]);
    setOwner(null);
    setPublishableKey(null);
    setClaimToken(null);
    setIdea("");
    setRefinements([]);
    setRefineError("");
    setErrorText("");
    setLoadedShareId(null);
    setState("idle");
    navigate("/vibe");
  }

  // The result experience renders once a validated spec and share exist.
  // previewUrl decides whether we frame the live app or fall back to a
  // blueprint-only view when the playground is at capacity.
  if (state === "done" && spec && share) {
    return (
      <PublicLayout>
        <main className="discovery-page vibe-page vibe-live-page">
          {share.previewUrl ? (
            <VibeStorefront
              claimToken={claimToken}
              onNewIdea={newIdea}
              onRefine={aiEnabled ? refineVibe : undefined}
              owner={owner}
              publishableKey={publishableKey}
              refineError={refineError}
              refinements={refinements}
              share={share}
              snippets={snippets}
              spec={spec}
            />
          ) : (
            <VibeCapacity
              onNewIdea={newIdea}
              share={share}
              snippets={snippets}
              spec={spec}
            />
          )}
        </main>
      </PublicLayout>
    );
  }

  return (
    <PublicLayout>
      <main className="discovery-page vibe-page">
        <div className="discover-intro">
          <p className="eyebrow">
            <Sparkles aria-hidden="true" size={15} /> Vibe lab
          </p>
          <h1>Describe your app. Watch it go live.</h1>
          <p>
            Tell us what you're building. m-stash spins up a real, working app on
            a short-lived sandbox — a storefront you can click through, with your
            owner sign-in, a downloadable starter, and the spec right behind it.
            No account needed.
          </p>
        </div>

        {available === null && !shareId ? (
          <p className="vibe-checking">Checking the lab…</p>
        ) : available === false && !shareId ? (
          <section className="empty-state">
            <Wand2 aria-hidden="true" size={28} />
            <h2>The vibe lab isn’t switched on here.</h2>
            <p>
              This deployment has neither the Try-it sandbox nor a model key
              enabled, so the lab is closed. Turn on <code>TRY_SANDBOX</code> (or
              set <code>GEMINI_API_KEY</code>) to unlock instant recipes. In the
              meantime, the <Link to="/public">live demo</Link> and the{" "}
              <a
                href="https://github.com/ranfysvalle02/m-stash/blob/main/quick.md"
                rel="noreferrer"
                target="_blank"
              >
                build guide
              </a>{" "}
              show m-stash in action.
            </p>
          </section>
        ) : (
          <>
            <Suspense fallback={null}>
              <RecipeLaunchpad
                disabled={state === "loading"}
                launchingId={launchingId}
                onLaunch={(id) => void runVibe({ recipe: id }, id)}
                onRemix={remixRecipe}
                recipes={recipes}
              />
            </Suspense>

            <div className="vibe-compose-head">
              <h2>Or describe your own</h2>
              <p>
                {aiEnabled
                  ? "Describe any app and the AI designs a matching spec — then it goes live on a sandbox."
                  : "No model key here, so ideas map to m-stash's built-in blueprints — still a real, live app."}
              </p>
            </div>

            <form className="vibe-form" onSubmit={submit}>
              <label>
                Your app idea
                <textarea
                  maxLength={250}
                  onChange={(event) => setIdea(event.target.value)}
                  placeholder="a site for my guitar and vinyl shop with in-store gigs and customer wishlists"
                  ref={ideaRef}
                  rows={3}
                  value={idea}
                />
              </label>
              <div className="vibe-examples">
                {vibeExamples.map((example) => (
                  <button
                    className="vibe-chip"
                    key={example}
                    onClick={() => setIdea(example)}
                    type="button"
                  >
                    {example}
                  </button>
                ))}
              </div>
              <button
                className="button primary"
                disabled={state === "loading" || !idea.trim()}
                type="submit"
              >
                {state === "loading" ? (
                  <>
                    <LoaderCircle aria-hidden="true" className="spin" size={17} />{" "}
                    Vibing…
                  </>
                ) : (
                  <>
                    <Wand2 aria-hidden="true" size={17} /> Vibe my app
                  </>
                )}
              </button>
            </form>

            {state === "error" && (
              <p className="form-error" role="alert">
                {errorText}
              </p>
            )}
          </>
        )}
      </main>
    </PublicLayout>
  );
}

// GenericSkillCallout offers the deployment-wide m-stash agent skill (served at
// /skill.md) as a one-click copy or download, so builders can teach Cursor,
// Claude Code, or Codex the whole API at once. It reveals no secret — the
// generic skill has no app key.
function GenericSkillCallout() {
  const skillUrl = `${window.location.origin}/skill.md`;
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  async function copySkill() {
    setFailed(false);
    try {
      const res = await fetch(skillUrl, { credentials: "omit" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      await navigator.clipboard.writeText(await res.text());
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setFailed(true);
      window.setTimeout(() => setFailed(false), 2400);
    }
  }
  return (
    <section aria-label="Agent skill" className="public-lookup agent-skill-callout">
      <div>
        <p className="eyebrow">
          <Wand2 aria-hidden="true" size={15} /> Plug-and-play agent skill
        </p>
        <h2>Hand m-stash to your coding agent.</h2>
        <p>
          <code>SKILL.md</code> teaches Cursor, Claude Code, or Codex the whole
          m-stash API — auth, ownership, endpoints, and the record shape — so it
          builds against this deployment with zero setup. Drop it into{" "}
          <code>.cursor/skills/</code> or <code>.claude/skills/</code>.
        </p>
      </div>
      <div className="agent-skill-actions">
        <button
          className="button primary"
          onClick={() => void copySkill()}
          type="button"
        >
          {copied ? (
            <Check aria-hidden="true" size={16} />
          ) : (
            <Copy aria-hidden="true" size={16} />
          )}{" "}
          {copied
            ? "SKILL.md copied"
            : failed
              ? "Copy failed — retry"
              : "Copy SKILL.md"}
        </button>
        <a className="button secondary" download href={`${skillUrl}?download=1`}>
          <Download aria-hidden="true" size={16} /> Download SKILL.md
        </a>
      </div>
    </section>
  );
}

function NamespaceLookupPage() {
  const vibeOn = useVibeAvailable();
  return (
    <PublicLayout>
      <main className="discovery-page">
        <div className="discover-intro">
          <p className="eyebrow">
            <Compass aria-hidden="true" size={15} /> For AI app builders
          </p>
          <h1>Give your AI-built app a backend.</h1>
          <StashersCounter />
          <p>
            Add sign-up, login, and private per-user data without wiring a
            database or writing security rules. m-stash handles identity and
            ownership behind a small API. MongoDB stays behind the curtain.
          </p>
          <div className="discover-actions">
            <a className="button primary" href="#try-live">
              <Sparkles aria-hidden="true" size={17} /> Try it live now
            </a>
            <Link className="button secondary" to="/tutorials/first-app-in-5-minutes">
              <GraduationCap aria-hidden="true" size={17} /> Build your first app
            </Link>
            {vibeOn ? (
              <Link className="discover-guide-link" to="/vibe">
                <Wand2 aria-hidden="true" size={16} /> Vibe a backend for your
                idea
              </Link>
            ) : (
              <Link className="discover-guide-link" to="/public">
                Explore the live demo{" "}
                <ArrowUpRight aria-hidden="true" size={16} />
              </Link>
            )}
          </div>
          <p className="builder-promise">
            Your users sign up in <em>your</em> app. No m-stash user account
            required.
          </p>
        </div>
        {vibeOn && (
          <Suspense fallback={null}>
            <RecipeStrip />
          </Suspense>
        )}
        <TryItLiveSection />
        <LiveApiDemo />
        <section className="scope-model" aria-labelledby="scope-model-title">
          <header>
            <p className="eyebrow">The risky backend work, already done</p>
            <h2 id="scope-model-title">
              Your AI builds the app. m-stash supplies the backend.
            </h2>
          </header>
          <article>
            <h3>Auth included</h3>
            <p>
              Ready-to-use sign-up, login, and sessions. Your app owns the
              experience; m-stash handles identity underneath.
            </p>
          </article>
          <article>
            <h3>Ownership enforced</h3>
            <p>
              The server scopes records to the signed-in user. The browser
              never chooses an owner or receives database credentials.
            </p>
          </article>
        </section>
        <section className="public-lookup" aria-labelledby="public-lookup-title">
          <div>
            <p className="eyebrow">MongoDB underneath</p>
            <h2 id="public-lookup-title">A small API between your app and your data.</h2>
            <p>
              Build against m-stash instead of MongoDB. Self-host it, keep
              control of your database, and reach it directly when you need
              the escape hatch.
            </p>
          </div>
          <a
            className="button secondary"
            href="https://github.com/ranfysvalle02/m-stash/blob/main/quick.md"
            rel="noreferrer"
            target="_blank"
          >
            Read the build guide <ArrowUpRight aria-hidden="true" size={16} />
          </a>
        </section>
        <GenericSkillCallout />
      </main>
    </PublicLayout>
  );
}

const sharedDataBuckets = [
  {
    type: "config",
    title: "Configuration",
    description: "App name, version, supported clients, and release settings.",
  },
  {
    type: "feature-flag",
    title: "Feature flags",
    description: "Deployment-controlled capabilities available to clients.",
  },
  {
    type: "catalog",
    title: "Catalogs",
    description: "Published inventories, plans, reference data, or menus.",
  },
  {
    type: "leaderboard",
    title: "Leaderboards",
    description: "Server-computed scores and ranked public results.",
  },
] as const;

function normalizeResourceType(value: string) {
  return value.trim().toLowerCase();
}

function resourceTypeValidationMessage(value: string) {
  if (value.length < 3 || value.length > 32) {
    return "Use 3-32 lowercase letters, numbers, or hyphens.";
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) {
    return "Start and end with a letter or number; use single hyphens between words.";
  }
  return "";
}

function PublicSharedDataPage() {
  const navigate = useNavigate();
  const [type, setType] = useState("config");
  const normalizedType = normalizeResourceType(type);
  const typeIssue = resourceTypeValidationMessage(normalizedType);
  function openBucket(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!typeIssue) navigate(`/public/${normalizedType}`);
  }
  return (
    <PublicLayout>
      <main className="discovery-page public-data-page">
        <div className="discover-intro">
          <p className="eyebrow">
            <Globe2 aria-hidden="true" size={15} /> Read-only live demo
          </p>
          <h1>Your app's backend, out loud.</h1>
          <p>
            Every record here is a live m-stash API response — the same backend
            an AI-built app calls for auth and per-user data. A developer demo,
            not a product to sign up for. Builders start with the{" "}
            <Link to="/guide">Quickstart</Link>.
          </p>
        </div>
        <section className="public-lookup" aria-labelledby="public-bucket-title">
          <div>
            <p className="eyebrow">Public buckets</p>
            <h2 id="public-bucket-title">Browse a public bucket</h2>
            <p>
              A type is a bucket such as config, feature-flag, catalog, or
              leaderboard. Only records explicitly marked public appear here.
            </p>
          </div>
          <form className="records-query" onSubmit={openBucket}>
            <label>
              Data type
              <input
                autoCapitalize="none"
                aria-describedby="public-type-help"
                aria-invalid={Boolean(typeIssue)}
                maxLength={32}
                onChange={(event) => setType(event.target.value)}
                placeholder="config"
                spellCheck={false}
                value={type}
              />
              <small
                className={
                  typeIssue ? "username-feedback invalid" : "username-feedback"
                }
                id="public-type-help"
              >
                {typeIssue || "Enter a public shared-data bucket."}
              </small>
            </label>
            <button className="button primary" disabled={Boolean(typeIssue)} type="submit">
              <ArrowUpRight aria-hidden="true" size={17} /> Open bucket
            </button>
          </form>
        </section>
        <section className="shared-bucket-grid" aria-label="Suggested public data buckets">
          {sharedDataBuckets.map((bucket) => (
            <Link key={bucket.type} to={`/public/${bucket.type}`}>
              <span>{bucket.type}</span>
              <h2>{bucket.title}</h2>
              <p>{bucket.description}</p>
              <ArrowUpRight aria-hidden="true" size={17} />
            </Link>
          ))}
        </section>
      </main>
    </PublicLayout>
  );
}

function PublicSharedResourceCollectionPage() {
  const { type = "" } = useParams();
  const [resources, setResources] = useState<PublicResourcePreview[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api
      .listPublicSharedResources(type)
      .then((page) => {
        if (active) {
          setResources(page.data);
          setNextCursor(page.page.nextCursor);
        }
      })
      .catch((requestError) => {
        if (active) setError(messageFromError(requestError));
      });
    return () => {
      active = false;
    };
  }, [type]);
  async function loadMore() {
    if (!nextCursor) return;
    try {
      const page = await api.listPublicSharedResources(type, nextCursor);
      setResources([...resources, ...page.data]);
      setNextCursor(page.page.nextCursor);
    } catch (requestError) {
      setError(messageFromError(requestError));
    }
  }
  return (
    <PublicLayout>
      <main className="discovery-page">
        <Link className="back-link" to="/public">
          <ArrowLeft aria-hidden="true" size={17} /> All public data
        </Link>
        <div className="discover-intro">
          <p className="eyebrow">
            <Globe2 aria-hidden="true" size={15} /> Public bucket
          </p>
          <h1>{type}</h1>
          <p>
            The exact JSON any client reads from{" "}
            <code>GET /v1/public/shared/resources/{type}</code> — the {type}{" "}
            records this app chose to make public. No auth, no keys.
          </p>
        </div>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {resources.length === 0 && !error ? (
          <section className="empty-state discovery-empty">
            <Globe2 aria-hidden="true" size={28} />
            <h2>Nothing public in {type} yet.</h2>
            <p>
              When this app publishes a public {type} record, it shows up here
              — and in the API — for every client, instantly.
            </p>
          </section>
        ) : (
          <div className="public-post-list">
            {resources.map((resource) => (
              <article className="public-post-preview" key={resource.slug}>
                <div>
                  <div className="post-meta">
                    <time dateTime={resource.createdAt}>
                      {displayDate(resource.createdAt)}
                    </time>
                    <span className="tag">{resource.type}</span>
                  </div>
                  <h2>
                    <Link to={`/public/${resource.type}/${resource.slug}`}>
                      {resource.title}
                    </Link>
                  </h2>
                  <p>
                    {resource.summary ||
                      "Open to read the full record."}
                  </p>
                </div>
                <Link
                  aria-label={`Open ${resource.title}`}
                  className="read-link"
                  to={`/public/${resource.type}/${resource.slug}`}
                >
                  <ArrowUpRight aria-hidden="true" size={19} />
                </Link>
              </article>
            ))}
          </div>
        )}
        {nextCursor && (
          <div className="load-more">
            <button
              className="button secondary"
              onClick={() => void loadMore()}
              type="button"
            >
              Load more
            </button>
          </div>
        )}
      </main>
    </PublicLayout>
  );
}

function PublicSharedResourcePage() {
  const { type = "", slug = "" } = useParams();
  const [resource, setResource] = useState<PublicResource>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api
      .getPublicSharedResource(type, slug)
      .then((value) => {
        if (active) setResource(value);
      })
      .catch((requestError) => {
        if (active) setError(messageFromError(requestError));
      });
    return () => {
      active = false;
    };
  }, [slug, type]);
  usePageTitle(resource?.title && `${resource.title} — m-stash`);
  return (
    <PublicLayout>
      {error ? (
        <StatePage title="This deployment record is unavailable" detail={error} />
      ) : !resource ? (
        <LoadingPage />
      ) : (
        <main className="reader-page">
          <Link className="back-link" to={`/public/${type}`}>
            <ArrowLeft aria-hidden="true" size={17} /> Public {type}
          </Link>
          <header className="article-header">
            <p className="eyebrow">
              /public/{resource.type}/{resource.slug}
            </p>
            <h1>{resource.title}</h1>
            {resource.summary && <p>{resource.summary}</p>}
          </header>
          <article className="markdown-body">
            <Markdown content={resource.content ?? ""} />
          </article>
          {resource.data && Object.keys(resource.data).length > 0 && (
            <section className="json-payload" aria-label="JSON payload">
              <p className="eyebrow">
                <Globe2 aria-hidden="true" size={15} /> The JSON any client reads
              </p>
              <pre>
                <code>{JSON.stringify(resource.data, null, 2)}</code>
              </pre>
            </section>
          )}
        </main>
      )}
    </PublicLayout>
  );
}

function PublicNamespacePage() {
  const { username = "" } = useParams();
  const navigate = useNavigate();
  const [namespace, setNamespace] = useState<PublicNamespace>();
  const [type, setType] = useState("record");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api
      .getPublicNamespace(username)
      .then((value) => {
        if (active) setNamespace(value);
      })
      .catch((requestError) => {
        if (active) setError(messageFromError(requestError));
      });
    return () => {
      active = false;
    };
  }, [username]);
  usePageTitle(
    namespace?.displayName && namespace.displayName !== username
      ? `${namespace.displayName} (@${username}) — m-stash`
      : undefined,
  );
  return (
    <PublicLayout>
      {error ? (
        <StatePage title="This namespace is unavailable" detail={error} />
      ) : !namespace ? (
        <LoadingPage />
      ) : (
        <main className="profile-page">
          <header className="profile-hero">
            <Avatar
              name={namespace.displayName || namespace.slug}
              url={namespace.avatarURL}
            />
            <div>
              <p className="eyebrow">@{namespace.slug}</p>
              <h1>{namespace.displayName || namespace.slug}</h1>
              {namespace.bio && <p>{namespace.bio}</p>}
            </div>
          </header>
          <section className="profile-posts">
            <h2>Browse public data</h2>
            <form
              className="records-query"
              onSubmit={(event) => {
                event.preventDefault();
                const value = type.trim().toLowerCase();
                if (value) navigate(`/${namespace.slug}/${value}`);
              }}
            >
              <label>
                Resource type
                <input
                  autoCapitalize="none"
                  onChange={(event) => setType(event.target.value)}
                  placeholder="record"
                  value={type}
                />
              </label>
              <button className="button primary" type="submit">
                Browse
              </button>
            </form>
          </section>
        </main>
      )}
    </PublicLayout>
  );
}

function PublicResourceCollectionPage() {
  const { username = "", type = "" } = useParams();
  const [resources, setResources] = useState<PublicResourcePreview[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api
      .listPublicResources(username, type)
      .then((page) => {
        if (active) {
          setResources(page.data);
          setNextCursor(page.page.nextCursor);
        }
      })
      .catch((requestError) => {
        if (active) setError(messageFromError(requestError));
      });
    return () => {
      active = false;
    };
  }, [type, username]);
  async function loadMore() {
    if (!nextCursor) return;
    try {
      const page = await api.listPublicResources(username, type, nextCursor);
      setResources([...resources, ...page.data]);
      setNextCursor(page.page.nextCursor);
    } catch (requestError) {
      setError(messageFromError(requestError));
    }
  }
  return (
    <PublicLayout>
      <main className="discovery-page">
        <div className="discover-intro">
          <p className="eyebrow">@{username}</p>
          <h1>{type}s</h1>
          <p>Public data from this namespace.</p>
        </div>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {resources.length === 0 && !error ? (
          <section className="empty-state discovery-empty">
            <Compass aria-hidden="true" size={28} />
            <h2>No public {type}s yet.</h2>
            <p>This namespace has not shared data of this type.</p>
          </section>
        ) : (
          <div className="public-post-list">
            {resources.map((resource) => (
              <article className="public-post-preview" key={resource.slug}>
                <div>
                  <div className="post-meta">
                    <time dateTime={resource.createdAt}>
                      {displayDate(resource.createdAt)}
                    </time>
                    <span className="tag">{resource.type}</span>
                  </div>
                  <h2>
                    <Link to={`/${username}/${resource.type}/${resource.slug}`}>
                      {resource.title}
                    </Link>
                  </h2>
                  <p>
                    {resource.summary ||
                      "Open this public resource to view the details."}
                  </p>
                </div>
                <Link
                  aria-label={`Open ${resource.title}`}
                  className="read-link"
                  to={`/${username}/${resource.type}/${resource.slug}`}
                >
                  <ArrowUpRight aria-hidden="true" size={19} />
                </Link>
              </article>
            ))}
          </div>
        )}
        {nextCursor && (
          <div className="load-more">
            <button
              className="button secondary"
              onClick={() => void loadMore()}
              type="button"
            >
              Load more
            </button>
          </div>
        )}
      </main>
    </PublicLayout>
  );
}

function PublicResourcePage() {
  const { username = "", type = "", slug = "" } = useParams();
  const [resource, setResource] = useState<PublicResource>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void api
      .getPublicResource(username, type, slug)
      .then((value) => {
        if (active) setResource(value);
      })
      .catch((requestError) => {
        if (active) setError(messageFromError(requestError));
      });
    return () => {
      active = false;
    };
  }, [slug, type, username]);
  usePageTitle(resource?.title && `${resource.title} by @${username} — m-stash`);
  return (
    <PublicLayout>
      {error ? (
        <StatePage title="This public resource is unavailable" detail={error} />
      ) : !resource ? (
        <LoadingPage />
      ) : (
        <main className="reader-page">
          <Link className="back-link" to={`/${username}/${type}`}>
            <ArrowLeft aria-hidden="true" size={17} /> @{username}/{type}
          </Link>
          <header className="article-header">
            <p className="eyebrow">
              /{username}/{resource.type}/{resource.slug}
            </p>
            <h1>{resource.title}</h1>
            {resource.summary && <p>{resource.summary}</p>}
          </header>
          <article className="markdown-body">
            <Markdown content={resource.content ?? ""} />
          </article>
        </main>
      )}
    </PublicLayout>
  );
}

// TutorialsPage lists the step-by-step tutorials served from tutorials/*.md.
function TutorialsPage() {
  const [tutorials, setTutorials] = useState<TutorialMeta[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    api
      .listTutorials()
      .then((list) => {
        if (active) setTutorials(list);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, []);
  return (
    <PublicLayout>
      <main className="discovery-page tutorials-page">
        <div className="discover-intro">
          <p className="eyebrow">
            <GraduationCap aria-hidden="true" size={15} /> Tutorials
          </p>
          <h1>Build on m-stash in minutes.</h1>
          <p>
            Short, copy-paste tutorials that run against this deployment as
            written. Start with an idea, end with an app you own — auth,
            private data, public pages, and a backend, no database setup.
          </p>
          <StashersCounter compact />
        </div>
        {failed ? (
          <p className="form-error" role="alert">
            Tutorials couldn't load. Refresh to try again.
          </p>
        ) : tutorials === null ? (
          <p className="vibe-checking">Loading tutorials…</p>
        ) : (
          <ol className="tutorial-grid">
            {tutorials.map((entry, index) => (
              <li key={entry.slug}>
                <Link className="tutorial-card" to={`/tutorials/${entry.slug}`}>
                  <span className="tutorial-step">{String(index + 1).padStart(2, "0")}</span>
                  <h2>{entry.title}</h2>
                  <p>{entry.summary}</p>
                  <span className="tutorial-meta">
                    <Clock aria-hidden="true" size={13} /> {entry.minutes} min · {entry.level}
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        )}
        <section className="tutorial-shortcuts" aria-label="Shortcuts">
          <a className="button secondary" href="/mstash.js" download>
            <Download aria-hidden="true" size={15} /> mstash.js client
          </a>
          <a className="button secondary" href="/skill.md?download=1" download>
            <Sparkles aria-hidden="true" size={15} /> Agent SKILL.md
          </a>
          <a className="button secondary" href="/llms.txt" rel="noreferrer" target="_blank">
            <BookOpen aria-hidden="true" size={15} /> API reference (llms.txt)
          </a>
        </section>
      </main>
    </PublicLayout>
  );
}

// TutorialPage renders one tutorial's Markdown, stamped server-side with this
// deployment's origin so every snippet runs as pasted.
function TutorialPage() {
  const { slug = "" } = useParams();
  const [tutorial, setTutorial] = useState<Tutorial | null>(null);
  const [all, setAll] = useState<TutorialMeta[]>([]);
  const [failedSlug, setFailedSlug] = useState("");
  useEffect(() => {
    let active = true;
    Promise.all([api.getTutorial(slug), api.listTutorials().catch(() => [] as TutorialMeta[])])
      .then(([next, list]) => {
        if (!active) return;
        setTutorial(next);
        setAll(list);
        window.scrollTo({ top: 0 });
      })
      .catch(() => {
        if (active) setFailedSlug(slug);
      });
    return () => {
      active = false;
    };
  }, [slug]);
  const current = tutorial?.slug === slug ? tutorial : null;
  usePageTitle(current ? `${current.title} — m-stash tutorials` : undefined);
  const index = all.findIndex((entry) => entry.slug === slug);
  const next = index >= 0 ? all[index + 1] : undefined;

  return (
    <PublicLayout>
      <main className="setup-page tutorial-page">
        <Link className="tutorial-back" to="/tutorials">
          <ArrowLeft aria-hidden="true" size={15} /> All tutorials
        </Link>
        {failedSlug === slug ? (
          <section className="empty-state">
            <h1>That tutorial doesn't exist.</h1>
            <p>
              <Link to="/tutorials">Browse all tutorials</Link>.
            </p>
          </section>
        ) : !current ? (
          <p className="vibe-checking">Loading…</p>
        ) : (
          <>
            <header className="tutorial-head">
              <p className="eyebrow">
                <GraduationCap aria-hidden="true" size={15} />
                {index >= 0 ? ` Tutorial ${index + 1} of ${all.length}` : " Tutorial"} · {current.minutes} min · {current.level}
              </p>
              <h1>{current.title}</h1>
              <p>{current.summary}</p>
            </header>
            <article className="markdown-body tutorial-body">
              <Suspense fallback={<p className="vibe-checking">Loading…</p>}>
                <LazyMarkdown content={current.markdown} interactive />
              </Suspense>
            </article>
            <footer className="tutorial-foot">
              <a className="tutorial-raw" href={`/v1/tutorials/${current.slug}.md`} rel="noreferrer" target="_blank">
                View as Markdown
              </a>
              {next ? (
                <Link className="button primary" to={`/tutorials/${next.slug}`}>
                  Next: {next.title} <ArrowRight aria-hidden="true" size={15} />
                </Link>
              ) : (
                <Link className="button primary" to="/console">
                  Open the console <ArrowRight aria-hidden="true" size={15} />
                </Link>
              )}
            </footer>
          </>
        )}
      </main>
    </PublicLayout>
  );
}

function GuidePage() {
  return (
    <PublicLayout>
      <main className="setup-page public-guide">
        <GuideContent />
      </main>
    </PublicLayout>
  );
}
function GuideContent() {
  return (
    <>
      <header className="guide-intro">
        <p className="eyebrow">
          <ShieldCheck aria-hidden="true" size={15} /> For AI app builders
        </p>
        <h1>Ship the app. Skip the backend setup.</h1>
        <p>
          Add sign-up, login, and server-enforced user ownership to the app
          you're building. Your users use your product; m-stash works behind
          its API. No m-stash accounts for your users, no database access in
          the frontend.
        </p>
        <div className="discover-actions">
          <a
            className="button primary"
            href="https://github.com/ranfysvalle02/m-stash/blob/main/quickstart.md"
            rel="noreferrer"
            target="_blank"
          >
            Start with the quickstart <ArrowUpRight aria-hidden="true" size={16} />
          </a>
          <Link className="discover-guide-link" to="/public">
            Explore the live demo <ArrowUpRight aria-hidden="true" size={16} />
          </Link>
        </div>
      </header>
      <TryItLiveSection />
      <section className="guide-section workflow-section">
        <div className="guide-section-heading">
          <p className="eyebrow">
            <BookOpen aria-hidden="true" size={15} /> Your path to production
          </p>
          <h2>Three steps. No hand-written ownership rules.</h2>
        </div>
        <ol className="workflow-list">
          <li>
            <span>01</span>
            <div>
              <h3>Deploy m-stash</h3>
              <p>
                Self-host the service with a MongoDB replica set and a few
                secrets. Keep your database and platform credentials on the
                server.
              </p>
            </div>
          </li>
          <li>
            <span>02</span>
            <div>
              <h3>Provision your app</h3>
              <p>
                Bootstrap a builder account with your platform token once, then
                sign in to the <Link to="/console">builder console</Link> to
                create apps and copy their keys — no platform token in the
                browser.
              </p>
            </div>
          </li>
          <li>
            <span>03</span>
            <div>
              <h3>Call the API from your product</h3>
              <p>
                Your UI owns sign-up and login. m-stash derives record ownership
                from the authenticated identity and enforces access on every
                request.
              </p>
            </div>
          </li>
          <li>
            <span>04</span>
            <div>
              <h3>Keep building</h3>
              <p>
                Store user data separately from app-wide config. Start private;
                choose deliberately when something should be shared or public.
              </p>
            </div>
          </li>
        </ol>
      </section>
      <section className="guide-section builder-examples">
        <div className="guide-section-heading">
          <p className="eyebrow">
            <Code2 aria-hidden="true" size={15} /> Build something real
          </p>
          <h2>Profiles for users. Config for your app.</h2>
          <p>
            Your app owns the sign-up screen. After m-stash returns a user token,
            save a profile under that identity. Manage shared config separately
            with an admin credential on your server.
          </p>
        </div>
        <div className="config-snippets">
          <CopyableSnippet
            title="Bootstrap a builder account"
            description="Run once on your server with the platform token. Then sign in to the console."
            code={[
              'curl "$API_URL/v1/builder/accounts" \\',
              '  -H "Authorization: Bearer $PLATFORM_TOKEN" \\',
              '  -H "Content-Type: application/json" \\',
              `  -d '{"email":"you@example.com","password":"a-long-unique-password"}'`,
            ].join("\n")}
          />
          <CopyableSnippet
            title="Create a private user profile"
            description="Run in your app. One script tag adds the client; the owner comes from the user's token, never the browser."
            code={[
              `<script src="${window.location.origin}/mstash-embed.js" data-app-key="pk_…"></script>`,
              '<script type="module">',
              '  await mStash.signup({ email, password, username });',
              '  await mStash.me.create("profile", {',
              '    slug: "main",',
              '    title: "My profile",',
              '    visibility: "private",',
              '    data: { displayName: "Ada" },',
              '  });',
              '</script>',
            ].join("\n")}
          />
          <CopyableSnippet
            title="Manage app-wide config"
            description="Run on a trusted server. Never expose APP_SECRET in browser code."
            code={`curl "$API_URL/v1/shared/resources/config" \\
  -H "X-M-Stash-App: $APP_KEY" \\
  -H "Authorization: Bearer $APP_SECRET" \\
  -H "Content-Type: application/json" \\
  -d '{"slug":"release","title":"Release config","visibility":"authenticated","data":{"version":"1.0.0"}}'`}
          />
        </div>
      </section>
      <section className="guide-section data-ownership-section">
        <div className="guide-section-heading">
          <p className="eyebrow">
            <ShieldCheck aria-hidden="true" size={15} /> Ownership without
            spoofing
          </p>
          <h2>The server derives authority instead of trusting a browser.</h2>
        </div>
        <div className="ownership-grid">
          <article>
            <h3>Personal data</h3>
            <p>
              Every profile, preference, and save record is written with the
              authenticated user’s resolved namespace and creator ID.
            </p>
          </article>
          <article>
            <h3>Shared app data</h3>
            <p>
              Administrators and trusted backends control app-wide facts such
              as app name, version, and feature configuration. Public shared
              records resolve at routes such as{" "}
              <code>/public/config/release</code>; public personal records
              resolve at{" "}
              <code>/alex-dev/record/profile</code>.
            </p>
          </article>
        </div>
      </section>
      <GenericSkillCallout />
    </>
  );
}

function CopyableSnippet({
  title,
  description,
  code,
}: {
  title: string;
  description: string;
  code: string;
}) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <article className="config-snippet">
      <div className="snippet-heading">
        <div>
          <h3>{title}</h3>
          <p>{description}</p>
        </div>
        <button
          aria-label={copied ? "Copied" : `Copy ${title} example`}
          className="icon-button"
          onClick={() => void copy()}
          title={copied ? "Copied" : "Copy example"}
          type="button"
        >
          {copied ? <Check aria-hidden="true" size={17} /> : <Copy aria-hidden="true" size={17} />}
        </button>
      </div>
      <pre><code>{code}</code></pre>
    </article>
  );
}

function FAQPage() {
  const questions = [
    ["What is m-stash?", "A backend layer for AI app builders. It gives your product sign-up, login, and server-enforced per-user data through an API, with MongoDB behind the service instead of exposed to your frontend."],
    ["Do my users need m-stash accounts?", "No. Your users sign up and log in through your product's UI. Your app calls the m-stash auth API behind the scenes; m-stash is infrastructure, not another consumer account your users need to manage."],
    ["How do I start building?", "Follow the Quickstart to self-host m-stash and configure MongoDB. Bootstrap a builder account once with your platform token, then use the builder console to create apps, copy their keys, edit allowed origins, and rotate secrets — no platform token in the browser."],
    ["What is the hosted sign-up page for?", "It creates a sample user in the live demo app so you can inspect the app-user experience. It does not create a developer account or provision an app. Builders should start with the Quickstart."],
    ["How does m-stash keep users' data separate?", "The API derives ownership from the authenticated identity. Clients do not send an owner ID, and the server applies that identity to reads and writes. Personal and app-wide data use separate scopes."],
    ["Do I need MongoDB in my frontend?", "No. Your application calls the m-stash API; database credentials stay server-side. MongoDB powers storage underneath and remains under your deployment's control."],
    ["Can I make records public?", "Yes, when your app deliberately chooses public visibility. Public data can be read without signing in, copied, and potentially indexed. Private is the default for records created through the workspace."],
    ["How do app keys work?", "The publishable key identifies your app and can be used in frontend requests. It does not grant access to private data. Keep platform tokens, passwords, and server-only app secrets out of browser code."],
    ["Who runs the hosted demo?", "The demo runs on Render and uses MongoDB. For production, you deploy and operate your own instance. This site does not publish an uptime guarantee, pricing commitment, or support response time."],
  ];
  return (
    <PublicLayout>
      <main className="setup-page information-page">
        <header className="information-intro">
          <p className="eyebrow">The essentials</p>
          <h1>Frequently asked questions</h1>
          <p>Builder-first answers about the backend layer and the hosted demo.</p>
        </header>
        <div className="faq-list">
          {questions.map(([question, answer]) => (
            <details key={question}>
              <summary>{question}</summary>
              <p>{answer}</p>
            </details>
          ))}
        </div>
        <p className="information-note">For details on data handling, read our <Link to="/privacy">Privacy Policy</Link>.</p>
      </main>
    </PublicLayout>
  );
}

function PrivacyPage() {
  return (
    <PublicLayout>
      <main className="setup-page information-page">
        <header className="information-intro">
          <p className="eyebrow">Last updated October 31, 2026</p>
          <h1>Privacy Policy</h1>
          <p>This policy describes the hosted m-stash developer demo. Signing up here creates a sample app-user account, not a developer account. The operator controls hosting, database access, and retention.</p>
        </header>
        <section><h2>What we store</h2><p>Your account includes your email address, a hashed password, username, and account identifiers. Your profile may include a display name, bio, avatar URL, and public visibility setting. Records include the content and structured data you submit, ownership identifiers, visibility, and creation and update times.</p></section>
        <section><h2>Why we use it</h2><p>This data lets the service sign you in, associate records with your account, enforce access rules, and deliver records to authorized clients. Authentication rate limiting uses IP-based identifiers. Browser sessions store hashed refresh tokens and expiry information.</p></section>
        <section><h2>Public and private data</h2><p>Signup creates a public sample welcome record containing your username and sample text. New records you create default to Private. Public records and public profile information are accessible without signing in; your email and password hash are not part of those public responses. Public is not an unlisted or secret-link mode.</p><p>Private means restricted by the application's access rules, not end-to-end encrypted. Authorized database and deployment operators may access stored data. Do not store passwords, payment details, or other sensitive secrets in records.</p></section>
        <section><h2>Cookies and external requests</h2><p>The app uses first-party cookies for access tokens, refresh sessions, and protection against cross-site request forgery. Access and refresh cookies are HttpOnly. These cookies are needed for browser sign-in; they are not advertising cookies.</p><p>Avatar and Markdown image URLs may cause your browser to contact external image hosts. Those hosts can receive your IP address and request metadata under their own policies.</p></section>
        <section><h2>Hosting, logs, and delivery</h2><p>This hosted deployment runs on Render and stores application data in MongoDB. Hosting and database providers process data needed to operate the service. The app logs request identifiers, methods, normalized routes, response statuses, and timing. Infrastructure providers may keep additional operational logs.</p><p>Mutations can leave event metadata in a durable event outbox. If administrators configure webhooks, event data may be sent to their chosen destinations. The operator is responsible for those destinations and their retention policies.</p></section>
        <section><h2>Retention and deletion</h2><p>Records remain stored until deleted. Session and rate-limit entries expire, although database cleanup may not be immediate. Deleting a record removes it from active record storage; copies in backups, logs, event history, webhook destinations, or third-party caches may remain according to the operator's policies.</p><p>There is currently no self-service account deletion or full account export. This site does not publish a fixed backup or log retention period. You can make your profile and records private or delete individual records from the workspace.</p></section>
        <section><h2>Requests and policy changes</h2><p>For account removal, access or correction requests, retention details, or privacy concerns, contact the operator of the deployment you use. A dedicated privacy contact and legal operator identity have not yet been published for this hosted site; this policy does not imply a staffed support channel.</p><p>Changes to this policy will appear on this page with an updated date. Self-hosted operators should provide their own identity, contact details, retention schedule, and any notices required in their jurisdiction.</p></section>
      </main>
    </PublicLayout>
  );
}

type BuilderIdentity = { id: string; email: string; operator?: boolean };

type BuilderState =
  | { kind: "loading" }
  | { kind: "anonymous" }
  | { kind: "authenticated"; builder: BuilderIdentity };

// consoleOAuthErrorMessage maps oauth_error codes to builder-console copy.
function consoleOAuthErrorMessage(code: string) {
  switch (code) {
    case "account_exists_link_required":
      return "A builder account with this email already exists. Sign in with your email and password.";
    case "signup_closed":
      return "New builder accounts aren't open on this deployment. Sign in with an existing account.";
    case "signup_capacity":
      return "Builder signups are at capacity for today. Please try again tomorrow.";
    default:
      return oauthErrorMessage(code);
  }
}

// One shared redemption per code, so StrictMode's double effect can't spend it twice.
const exchangeBuilderCodeOnce = onceByKey((code: string) => api.builderExchangeOAuthCode(code));

function ConsolePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  // A ?claim=<pk> deep link survives sign-in or signup because it lives in the
  // URL, which ConsolePage reads regardless of auth state.
  const claimPk = searchParams.get("claim");
  const claimName = searchParams.get("name");
  // Read once on first render: a keep link's #t=<token> and a provider return.
  const [oauthReturn] = useState(() => {
    adoptClaimFragment(claimPk);
    return takeOAuthReturn();
  });
  const [state, setState] = useState<BuilderState>({ kind: "loading" });
  const [capabilities, setCapabilities] = useState<ServiceCapabilities | null>(null);
  const [authError, setAuthError] = useState(
    oauthReturn.error ? consoleOAuthErrorMessage(oauthReturn.error) : "",
  );

  useEffect(() => {
    let active = true;
    async function finishOAuth(code: string) {
      try {
        const result = await exchangeBuilderCodeOnce(code);
        if (active) setState({ kind: "authenticated", builder: result.builder });
      } catch (requestError) {
        if (active) {
          setAuthError(messageFromError(requestError));
          setState({ kind: "anonymous" });
        }
      }
    }
    async function restore() {
      try {
        const builder = await api.builderMe();
        if (active) setState({ kind: "authenticated", builder });
        return;
      } catch {
        // Fall through to a refresh attempt before giving up.
      }
      try {
        await api.builderRefresh();
        const builder = await api.builderMe();
        if (active) setState({ kind: "authenticated", builder });
      } catch {
        if (active) setState({ kind: "anonymous" });
      }
    }
    if (oauthReturn.code) void finishOAuth(oauthReturn.code);
    else void restore();
    return () => {
      active = false;
    };
  }, [oauthReturn]);

  useEffect(() => {
    let active = true;
    api
      .getServiceManifest()
      .then((caps) => {
        if (active) setCapabilities(caps);
      })
      .catch(() => {
        if (active) setCapabilities({ trySandbox: false, builderSignup: false, operatorConfigured: false, vibeEnabled: false, vibeAIEnabled: false, oauthProviders: [], emailEnabled: false });
      });
    return () => {
      active = false;
    };
  }, []);

  function clearClaim() {
    const next = new URLSearchParams(searchParams);
    next.delete("claim");
    next.delete("name");
    setSearchParams(next, { replace: true });
  }

  return (
    <PublicLayout>
      {state.kind === "loading" ? (
        <LoadingPage />
      ) : state.kind === "anonymous" ? (
        <ConsoleLogin
          signupEnabled={capabilities?.builderSignup ?? false}
          providers={capabilities?.oauthProviders ?? []}
          emailEnabled={capabilities?.emailEnabled ?? false}
          claimPk={claimPk}
          claimName={claimName}
          initialError={authError}
          onAuthenticated={(builder) =>
            setState({ kind: "authenticated", builder })
          }
        />
      ) : (
        <ConsoleDashboard
          builder={state.builder}
          emailEnabled={capabilities?.emailEnabled ?? false}
          claimPk={claimPk}
          claimName={claimName}
          onClaimConsumed={clearClaim}
          onSignedOut={() => setState({ kind: "anonymous" })}
        />
      )}
    </PublicLayout>
  );
}

type OperatorState =
  | { kind: "loading" }
  | { kind: "anonymous" }
  | { kind: "authorized"; id: string; email: string }
  | { kind: "forbidden"; email: string };

// OperatorConsolePage guards the /admin surface: it only renders the lazy-loaded
// OperatorConsole for a signed-in super-operator. A builder who isn't an operator
// gets a clear "operator only" message, and everyone else sees the sign-in form.
function OperatorConsolePage() {
  const [state, setState] = useState<OperatorState>({ kind: "loading" });
  const navigate = useNavigate();

  useEffect(() => {
    let active = true;
    async function check() {
      const me = await api.builderMe();
      if (!active) return;
      if (me.operator) setState({ kind: "authorized", id: me.id, email: me.email });
      else setState({ kind: "forbidden", email: me.email });
    }
    async function restore() {
      try {
        await check();
        return;
      } catch {
        // Fall through to a refresh attempt before giving up.
      }
      try {
        await api.builderRefresh();
        await check();
      } catch {
        if (active) setState({ kind: "anonymous" });
      }
    }
    void restore();
    return () => {
      active = false;
    };
  }, []);

  function handleAuthenticated(builder: BuilderIdentity) {
    if (builder.operator) setState({ kind: "authorized", id: builder.id, email: builder.email });
    else setState({ kind: "forbidden", email: builder.email });
  }

  if (state.kind === "loading") {
    return (
      <PublicLayout>
        <LoadingPage />
      </PublicLayout>
    );
  }

  if (state.kind === "anonymous") {
    return (
      <PublicLayout>
        <ConsoleLogin admin signupEnabled={false} claimPk={null} onAuthenticated={handleAuthenticated} />
      </PublicLayout>
    );
  }

  if (state.kind === "forbidden") {
    return (
      <PublicLayout>
        <main className="setup-page information-page">
          <header className="information-intro">
            <p className="eyebrow">Deployment admin</p>
            <h1>Operator access only.</h1>
            <p>
              {state.email} isn’t an operator on this deployment. The operator is bootstrapped
              from <code>ADMIN_EMAIL</code> / <code>ADMIN_PASSWORD</code>, or promoted by an
              existing operator.
            </p>
          </header>
          <p className="information-note">
            <Link to="/console">Go to the builder console</Link>
          </p>
        </main>
      </PublicLayout>
    );
  }

  return (
    <PublicLayout>
      <Suspense fallback={<LoadingPage />}>
        <OperatorConsole
          email={state.email}
          selfId={state.id}
          onSignedOut={() => setState({ kind: "anonymous" })}
          onBackToConsole={() => navigate("/console")}
        />
      </Suspense>
    </PublicLayout>
  );
}

function ConsoleLogin({
  onAuthenticated,
  signupEnabled,
  claimPk,
  claimName = null,
  providers = [],
  emailEnabled = false,
  initialError = "",
  admin = false,
}: {
  onAuthenticated: (builder: BuilderIdentity) => void;
  signupEnabled: boolean;
  claimPk: string | null;
  claimName?: string | null;
  providers?: string[];
  emailEnabled?: boolean;
  initialError?: string;
  admin?: boolean;
}) {
  // null until the visitor picks a tab. The manifest (signupEnabled) arrives
  // after first render, so the default is derived, not frozen at mount: a keep
  // link opens on "Create account" once signup is known to be open.
  const [mode, setMode] = useState<ConsoleAuthMode | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState(initialError);
  const [submitting, setSubmitting] = useState(false);
  const effectiveMode = consoleAuthMode(signupEnabled, mode, claimPk);
  const socialProviders = admin ? [] : providers;
  const keeping = claimName ? `“${claimName}”` : "the app you just built";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setSubmitting(true);
    try {
      const result =
        effectiveMode === "signup"
          ? await api.builderSignup(email, password)
          : await api.builderLogin(email, password);
      onAuthenticated(result.builder);
    } catch (requestError) {
      // An existing builder who landed on "Create account" just needs to sign in.
      if (effectiveMode === "signup" && requestError instanceof APIError && requestError.status === 409) {
        setMode("signin");
        setPassword("");
        setError("You already have a builder account with this email. Sign in to continue.");
      } else {
        setError(messageFromError(requestError));
      }
    } finally {
      setSubmitting(false);
    }
  }

  function startSocial(provider: string) {
    window.location.assign(api.builderOAuthStartUrl(provider, window.location.pathname + window.location.search));
  }

  return (
    <main className="setup-page information-page">
      <header className="information-intro">
        <p className="eyebrow">{admin ? "Deployment admin" : "Builder console"}</p>
        <h1>
          {admin
            ? "Sign in to the deployment admin."
            : claimPk
              ? effectiveMode === "signup"
                ? `Create a free account to keep ${keeping}.`
                : `Sign in to keep ${keeping}.`
              : effectiveMode === "signup"
                ? "Create your builder account."
                : "Sign in to manage your apps."}
        </h1>
        <p>
          {admin
            ? "Sign in with your operator credentials — the ADMIN_EMAIL / ADMIN_PASSWORD set on this deployment — to tune live settings, manage the fleet, and inspect traffic."
            : claimPk
              ? signupEnabled
                ? "Your app moves into your account in one click — same publishable key, every user and record kept, and it stops expiring."
                : "Sign in to your builder account and the app moves in with the same key and all its data. New builder accounts on this deployment are created by its operator."
              : signupEnabled
                ? "Create a free builder account or sign in. This console never sees the platform token."
                : "Sign in to manage your apps. This console never sees the platform token."}
        </p>
      </header>
      {signupEnabled && (
        <div className="console-auth-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={effectiveMode === "signin"} className={effectiveMode === "signin" ? "active" : ""} onClick={() => setMode("signin")}>
            Sign in
          </button>
          <button type="button" role="tab" aria-selected={effectiveMode === "signup"} className={effectiveMode === "signup" ? "active" : ""} onClick={() => setMode("signup")}>
            Create account
          </button>
        </div>
      )}
      <form className="profile-form console-form" onSubmit={submit}>
        <label>
          Email
          <input
            autoComplete="email"
            onChange={(event) => setEmail(event.target.value)}
            required
            type="email"
            value={email}
          />
        </label>
        <label>
          Password
          <input
            autoComplete={effectiveMode === "signup" ? "new-password" : "current-password"}
            minLength={effectiveMode === "signup" ? 12 : undefined}
            onChange={(event) => setPassword(event.target.value)}
            placeholder={effectiveMode === "signup" ? "at least 12 characters" : undefined}
            required
            type="password"
            value={password}
          />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button className="button primary" disabled={submitting} type="submit">
            {submitting ? (
              <LoaderCircle aria-hidden="true" className="spin" size={17} />
            ) : (
              <ChevronRight aria-hidden="true" size={17} />
            )}{" "}
            {effectiveMode === "signup" ? (claimPk ? "Create account and keep app" : "Create account") : claimPk ? "Sign in and keep app" : "Sign in"}
          </button>
        </div>
      </form>
      {socialProviders.length > 0 && (
        <div className="oauth-options console-oauth">
          <div className="oauth-divider">
            <span>or</span>
          </div>
          {socialProviders.map((provider) => (
            <button
              className="button secondary full-width"
              disabled={submitting}
              key={provider}
              onClick={() => startSocial(provider)}
              type="button"
            >
              <LogIn aria-hidden="true" size={17} /> {oauthLabel(provider)}
            </button>
          ))}
        </div>
      )}
      {effectiveMode === "signup" ? (
        <p className="information-note">
          {emailEnabled
            ? "We'll send a verification link to confirm your address. Your free plan has per-app limits you can see once you're in."
            : "Free accounts aren’t email-verified on this deployment. Use an address you control; your plan has per-app limits you can see once you’re in."}
        </p>
      ) : !signupEnabled && !admin ? (
        <p className="information-note">
          No builder account yet? New accounts on this deployment are created by
          its operator — see the <Link to="/guide">builder guide</Link>.
        </p>
      ) : null}
      {!admin && effectiveMode === "signin" && emailEnabled && (
        <p className="information-note">
          <Link to="/forgot-password?console=1">Forgot your password?</Link>
        </p>
      )}
      {!admin && effectiveMode === "signin" && socialProviders.length > 0 && (
        <p className="information-note">
          Signed up with {socialProviders.map(oauthProviderName).join(" or ")}? Use
          that button — those accounts have no password.
        </p>
      )}
    </main>
  );
}

// ClaimSandboxDialog promotes a sandbox into the signed-in builder's account. It
// reads the one-time claim token from localStorage (persisted when the sandbox
// was created) and falls back to a paste field when it's missing — e.g. claiming
// from a different device than the one that built the sandbox.
function ClaimSandboxDialog({
  publishableKey,
  appName,
  atAppCap,
  maxApps,
  onClaimed,
  onClose,
}: {
  publishableKey: string;
  appName: string | null;
  atAppCap: boolean;
  maxApps?: number;
  onClaimed: (app: BuilderApp, secretKey: string) => void;
  onClose: () => void;
}) {
  const storedToken = loadClaimToken(publishableKey);
  const [token, setToken] = useState(storedToken ?? "");
  const [displayName, setDisplayName] = useState(appName ?? "");
  const [origin, setOrigin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const trimmedOrigin = origin.trim();
      const result = await api.claimApp({
        publishableKey,
        claimToken: token.trim(),
        allowedOrigins: trimmedOrigin ? [trimmedOrigin] : undefined,
        displayName: displayName.trim() || undefined,
      });
      // The claim token is single-use; drop the local copy once it's spent.
      try {
        localStorage.removeItem(claimStorageKey(publishableKey));
      } catch {
        // Ignore storage failures; the token is already consumed server-side.
      }
      onClaimed(result.data, result.secretKey);
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="console-claim" role="region" aria-label="Claim sandbox">
      <p className="eyebrow">
        <Sparkles aria-hidden="true" size={15} /> Keep your sandbox
      </p>
      <h2>{appName ? `Keep “${appName}”` : "Keep this app"}</h2>
      <p>
        It moves into your account and stops expiring. The publishable key{" "}
        <code>{publishableKey}</code> and every user and record stay exactly as
        they are; a fresh secret key is shown once.
      </p>
      {atAppCap && (
        <p className="form-error" role="alert">
          Your free plan holds {maxApps ?? "a limited number of"} apps and you're at the limit.
          Delete an app below to make room, then keep this one.
        </p>
      )}
      <form className="profile-form" onSubmit={submit}>
        {!storedToken && (
          <label>
            Claim token
            <input
              onChange={(event) => setToken(event.target.value.trim())}
              placeholder="paste the one-time claim token"
              required
              spellCheck={false}
              value={token}
            />
            <small>
              This device doesn't have it. On the device that built the app, use
              “Keep on another device” to send yourself a link, or paste the token
              from your <code>POST /v1/try</code> response.
            </small>
          </label>
        )}
        <div className="form-grid">
          <label>
            App name (optional)
            <input maxLength={80} onChange={(event) => setDisplayName(event.target.value)} placeholder="My app" value={displayName} />
          </label>
          <label>
            Site origin (optional)
            <input onChange={(event) => setOrigin(event.target.value)} placeholder="https://app.example.com" value={origin} />
            <small>Leave empty to keep the app open to any website while you build.</small>
          </label>
        </div>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button className="button primary" disabled={busy || !token.trim() || atAppCap} type="submit">
            {busy ? <LoaderCircle aria-hidden="true" className="spin" size={17} /> : <Check aria-hidden="true" size={17} />} Keep this app
          </button>
          <button className="text-button" onClick={onClose} type="button">
            Not now
          </button>
        </div>
      </form>
    </section>
  );
}

function ConsoleDashboard({
  builder,
  emailEnabled = false,
  claimPk,
  claimName = null,
  onClaimConsumed,
  onSignedOut,
}: {
  builder: BuilderIdentity;
  emailEnabled?: boolean;
  claimPk: string | null;
  claimName?: string | null;
  onClaimConsumed: () => void;
  onSignedOut: () => void;
}) {
  const [apps, setApps] = useState<BuilderApp[]>();
  const [error, setError] = useState("");
  const [reveal, setReveal] = useState<{
    app: BuilderApp;
    secretKey: string;
    rotated: boolean;
    claimed?: boolean;
  }>();
  const [displayName, setDisplayName] = useState("");
  const [slug, setSlug] = useState("");
  const [adminEmail, setAdminEmail] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [creating, setCreating] = useState(false);
  const [copied, setCopied] = useState("");
  const [me, setMe] = useState<BuilderMe>();
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [sendingVerify, setSendingVerify] = useState(false);
  const [verifyNotice, setVerifyNotice] = useState("");

  useEffect(() => {
    let active = true;
    void api
      .listBuilderApps()
      .then((list) => {
        if (active) setApps(list);
      })
      .catch((requestError) => {
        if (active) {
          setApps([]);
          setError(messageFromError(requestError));
        }
      });
    void api
      .builderMe()
      .then((value) => {
        if (active) setMe(value);
      })
      .catch(() => {
        // Plan metadata is best-effort; management still works without it.
      });
    return () => {
      active = false;
    };
  }, []);

  const isFreePlan = me?.plan === "free";
  const isBuilderVerified = me?.emailVerified;
  const appCount = apps?.length ?? me?.appCount ?? 0;
  const atAppCap = isFreePlan && typeof me?.maxApps === "number" && me.maxApps > 0 && appCount >= me.maxApps;

  async function sendBuilderVerification() {
    setSendingVerify(true);
    setVerifyNotice("");
    try {
      const res = await api.builderRequestEmailVerification();
      if (res.alreadyVerified) {
        setMe((current) => (current ? { ...current, emailVerified: true } : current));
        setVerifyNotice("Email is verified.");
      } else {
        setVerifyNotice("Verification email sent — check your inbox.");
      }
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setSendingVerify(false);
    }
  }

  function handleClaimed(claimedApp: BuilderApp, secretKey: string) {
    setReveal({ app: claimedApp, secretKey, rotated: false, claimed: true });
    setApps((current) => {
      const rest = (current ?? []).filter((item) => item.id !== claimedApp.id);
      return [claimedApp, ...rest];
    });
    setHighlightId(claimedApp.id);
    setMe((current) => (current ? { ...current, appCount: (current.appCount ?? 0) + 1 } : current));
    onClaimConsumed();
  }

  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      window.setTimeout(() => setCopied(""), 1500);
    } catch {
      setCopied("");
    }
  }

  // The secret key is shown exactly once, so the reveal card offers a .env with
  // everything an app needs — the one place the plaintext secret is available.
  function downloadEnv(app: BuilderApp, secretKey: string) {
    const env = [
      `# m-stash configuration for ${app.displayName}`,
      `M_STASH_URL=${window.location.origin}`,
      `# Publishable key — safe to expose in frontend builds.`,
      `M_STASH_PUBLISHABLE_KEY=${app.publishableKey}`,
      `# Secret key — server-only. Keep it out of the browser and out of git.`,
      `M_STASH_SECRET_KEY=${secretKey}`,
      ``,
    ].join("\n");
    const url = URL.createObjectURL(new Blob([env], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = ".env";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  async function createApp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setCreating(true);
    try {
      const input: BuilderAppInput = { slug, displayName };
      if (adminEmail && adminPassword) {
        input.adminEmail = adminEmail;
        input.adminPassword = adminPassword;
      }
      const result = await api.createBuilderApp(input);
      setReveal({ app: result.data, secretKey: result.secretKey, rotated: false });
      setApps((current) => [result.data, ...(current ?? [])]);
      setDisplayName("");
      setSlug("");
      setAdminEmail("");
      setAdminPassword("");
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setCreating(false);
    }
  }

  async function signOut() {
    try {
      await api.builderLogout();
    } finally {
      onSignedOut();
    }
  }

  function handleUpdated(updated: BuilderApp) {
    setApps((current) =>
      (current ?? []).map((item) => (item.id === updated.id ? updated : item)),
    );
  }

  function handleRotated(app: BuilderApp, secretKey: string) {
    setReveal({ app, secretKey, rotated: true });
  }

  function handleDeleted(deleted: BuilderApp) {
    setApps((current) => (current ?? []).filter((item) => item.id !== deleted.id));
    setMe((current) => (current ? { ...current, appCount: Math.max(0, (current.appCount ?? 1) - 1) } : current));
  }

  return (
    <main className="setup-page console-page">
      <div className="console-head">
        <div>
          <p className="eyebrow">Builder console</p>
          <h1>Your apps</h1>
          <p className="console-id">
            Signed in as {builder.email}
            {emailEnabled && isBuilderVerified === false && (
              <>
                {" "}
                <button
                  className="text-button"
                  disabled={sendingVerify}
                  onClick={() => void sendBuilderVerification()}
                  type="button"
                >
                  {sendingVerify ? "Sending…" : "Verify email"}
                </button>
              </>
            )}
            {emailEnabled && isBuilderVerified === true && (
              <>
                {" "}
                <span className="console-plan-badge">Verified</span>
              </>
            )}
            {isFreePlan && (
              <>
                {" "}
                <span className="console-plan-badge">Free tier</span>
                {typeof me?.maxApps === "number" && me.maxApps > 0 ? (
                  <span className="console-plan-count">
                    {appCount} of {me.maxApps} apps
                  </span>
                ) : null}
              </>
            )}
          </p>
        </div>
        <button className="text-button" onClick={() => void signOut()} type="button">
          <LogOut aria-hidden="true" size={16} /> Sign out
        </button>
      </div>
      {verifyNotice && (
        <p className="save-state console-verify-notice" role="status">
          <Check aria-hidden="true" size={16} /> {verifyNotice}
        </p>
      )}

      {me?.operator && (
        <Link className="console-operator-banner" to="/admin">
          <ShieldCheck aria-hidden="true" size={17} />
          <span>
            <strong>You’re an operator.</strong> Open the deployment admin to tune live
            settings, manage the fleet, and inspect traffic.
          </span>
          <ChevronRight aria-hidden="true" size={17} />
        </Link>
      )}

      {claimPk && (
        <ClaimSandboxDialog
          appName={claimName}
          atAppCap={atAppCap}
          key={claimPk}
          maxApps={me?.maxApps}
          onClaimed={handleClaimed}
          onClose={onClaimConsumed}
          publishableKey={claimPk}
        />
      )}

      {reveal && (
        <section className="console-secret" role="alert">
          <p className="eyebrow">
            <ShieldCheck aria-hidden="true" size={15} /> Save your secret key now
          </p>
          <h2>
            {reveal.rotated
              ? `New secret key for ${reveal.app.displayName}`
              : `${reveal.app.displayName} is ready.`}
          </h2>
          <p>
            The secret key is shown once. Store it on your server; it is never
            displayed again{reveal.rotated ? ", and the previous key no longer works" : ""}.
          </p>
          {reveal.claimed && (
            <p className="console-secret-next">
              <strong>Next:</strong> set an owner login you'll remember under{" "}
              <strong>Owner login</strong> on the app card below — it's how you
              sign in to your app to manage its public data.
            </p>
          )}
          <div className="key-row">
            <span>Publishable key</span>
            <code>{reveal.app.publishableKey}</code>
            <button
              aria-label="Copy publishable key"
              className="icon-button"
              onClick={() => void copy("pk", reveal.app.publishableKey)}
              type="button"
            >
              {copied === "pk" ? (
                <Check aria-hidden="true" size={16} />
              ) : (
                <Copy aria-hidden="true" size={16} />
              )}
            </button>
          </div>
          <div className="key-row">
            <span>Secret key</span>
            <code>{reveal.secretKey}</code>
            <button
              aria-label="Copy secret key"
              className="icon-button"
              onClick={() => void copy("sk", reveal.secretKey)}
              type="button"
            >
              {copied === "sk" ? (
                <Check aria-hidden="true" size={16} />
              ) : (
                <Copy aria-hidden="true" size={16} />
              )}
            </button>
          </div>
          <div className="console-secret-actions">
            <button
              className="button secondary"
              onClick={() => downloadEnv(reveal.app, reveal.secretKey)}
              type="button"
            >
              <Download aria-hidden="true" size={15} /> Download .env
            </button>
            <button
              className="button secondary"
              onClick={() => setReveal(undefined)}
              type="button"
            >
              I saved the secret key
            </button>
          </div>
        </section>
      )}

      <section className="console-create">
        <h2>Create an app</h2>
        <form className="profile-form" onSubmit={createApp}>
          <div className="form-grid">
            <label>
              App name
              <input
                maxLength={80}
                onChange={(event) => setDisplayName(event.target.value)}
                placeholder="Arcade"
                required
                value={displayName}
              />
            </label>
            <label>
              Slug
              <input
                autoCapitalize="none"
                onChange={(event) => setSlug(normalizeResourceType(event.target.value))}
                placeholder="arcade"
                required
                spellCheck={false}
                value={slug}
              />
            </label>
          </div>
          <div className="form-grid">
            <label>
              Admin email (optional)
              <input
                onChange={(event) => setAdminEmail(event.target.value)}
                placeholder="admin@example.com"
                type="email"
                value={adminEmail}
              />
            </label>
            <label>
              Admin password (optional)
              <input
                minLength={12}
                onChange={(event) => setAdminPassword(event.target.value)}
                placeholder="at least 12 characters"
                type="password"
                value={adminPassword}
              />
            </label>
          </div>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          {atAppCap && (
            <p className="form-error" role="alert">
              You’ve reached your free-plan limit of {me?.maxApps} apps. Delete one to add another.
            </p>
          )}
          <div className="form-actions">
            <button
              className="button primary"
              disabled={creating || !slug || !displayName || atAppCap}
              type="submit"
            >
              {creating ? (
                <LoaderCircle aria-hidden="true" className="spin" size={17} />
              ) : (
                <Plus aria-hidden="true" size={17} />
              )}{" "}
              Create app
            </button>
          </div>
        </form>
      </section>

      <section className="console-apps">
        <h2>Apps</h2>
        {!apps ? (
          <LoadingRows />
        ) : apps.length === 0 ? (
          <p className="console-empty">No apps yet. Create your first one above.</p>
        ) : (
          <ul className="console-app-list">
            {apps.map((item) => (
              <ConsoleAppRow
                app={item}
                freePlan={isFreePlan}
                highlight={item.id === highlightId}
                key={item.id}
                onError={setError}
                onRotated={handleRotated}
                onUpdated={handleUpdated}
                onDeleted={handleDeleted}
              />
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

function ConsoleAppRow({
  app,
  freePlan,
  highlight,
  onRotated,
  onUpdated,
  onDeleted,
  onError,
}: {
  app: BuilderApp;
  freePlan: boolean;
  highlight: boolean;
  onRotated: (app: BuilderApp, secretKey: string) => void;
  onUpdated: (app: BuilderApp) => void;
  onDeleted: (app: BuilderApp) => void;
  onError: (message: string) => void;
}) {
  const [origins, setOrigins] = useState((app.allowedOrigins ?? []).join("\n"));
  const [busy, setBusy] = useState<"" | "save" | "rotate" | "active" | "delete">("");
  const [copied, setCopied] = useState(false);
  const [savedOrigins, setSavedOrigins] = useState(false);
  const [usage, setUsage] = useState<BuilderAppUsage>();
  const [connectTab, setConnectTab] = useState<"" | "embed" | "run" | "code" | "ai">("");
  const [showInspector, setShowInspector] = useState(false);
  // A freshly kept vibe app opens straight to its owner login, the one thing
  // the sandbox's throwaway credentials can't give the builder.
  const [showOwner, setShowOwner] = useState(() => highlight && Boolean(app.vibe));
  const [showAtlas, setShowAtlas] = useState(false);
  const cardRef = useRef<HTMLLIElement>(null);

  const loadUsage = useCallback(() => {
    void api
      .builderAppUsage(app.id)
      .then((value) => setUsage(value))
      .catch(() => {
        // Usage is best-effort; a failure should not block management.
      });
  }, [app.id]);

  useEffect(() => {
    loadUsage();
  }, [loadUsage]);

  // A freshly-claimed app scrolls into view and flashes so the builder sees it.
  useEffect(() => {
    if (highlight && cardRef.current) {
      cardRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [highlight]);

  // An app with no listed origins (or "*") is open to every website: great
  // for getting started, but anyone can then embed its sign-up on their page.
  const listedOrigins = (app.allowedOrigins ?? []).filter((value) => value && value !== "*");
  const allowsAnyOrigin = listedOrigins.length === 0 || (app.allowedOrigins ?? []).includes("*");

  const connectSnippet = [
    `const API_URL = "${window.location.origin}";`,
    `const APP_KEY = "${app.publishableKey}";`,
    "",
    "// Keep the bearer token your sign-up/login returns and send it on every",
    "// authed request. Use credentials: \"omit\" — m-stash never relies on cookies",
    "// from a third-party frontend.",
    "export async function signUp(email, password, username) {",
    "  const res = await fetch(`${API_URL}/v1/auth/signup?app=${APP_KEY}`, {",
    '    method: "POST",',
    '    credentials: "omit",',
    '    headers: { "X-M-Stash-App": APP_KEY, "Content-Type": "application/json" },',
    "    body: JSON.stringify({ email, password, username }),",
    "  });",
    '  if (!res.ok) throw new Error("Sign-up failed");',
    "  return res.json(); // { token, user, namespace }",
    "}",
    "",
    "export async function saveRecord(token, type, body) {",
    "  const res = await fetch(`${API_URL}/v1/me/resources/${type}?app=${APP_KEY}`, {",
    '    method: "POST",',
    '    credentials: "omit",',
    "    headers: {",
    '      "X-M-Stash-App": APP_KEY,',
    "      Authorization: `Bearer ${token}`,",
    '      "Content-Type": "application/json",',
    "    },",
    "    body: JSON.stringify(body),",
    "  });",
    '  if (!res.ok) throw new Error("Save failed");',
    "  return res.json();",
    "}",
  ].join("\n");

  async function copyKey() {
    try {
      await navigator.clipboard.writeText(app.publishableKey);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  async function saveOrigins() {
    setBusy("save");
    onError("");
    try {
      const list = origins
        .split(/[\n,]/)
        .map((value) => value.trim())
        .filter(Boolean);
      const updated = await api.updateBuilderApp(app.id, { allowedOrigins: list });
      onUpdated(updated);
      setOrigins((updated.allowedOrigins ?? []).join("\n"));
      setSavedOrigins(true);
      window.setTimeout(() => setSavedOrigins(false), 1500);
    } catch (requestError) {
      onError(messageFromError(requestError));
    } finally {
      setBusy("");
    }
  }

  // Lets the AI handoff panel allow-list a dev origin with one click.
  async function addAllowedOrigin(origin: string) {
    const current = (app.allowedOrigins ?? []).filter(Boolean);
    if (current.includes(origin)) return;
    const list = [...current, origin];
    onError("");
    try {
      const updated = await api.updateBuilderApp(app.id, { allowedOrigins: list });
      onUpdated(updated);
      setOrigins((updated.allowedOrigins ?? []).join("\n"));
    } catch (requestError) {
      onError(messageFromError(requestError));
    }
  }

  async function rotate() {
    setBusy("rotate");
    onError("");
    try {
      const result = await api.rotateBuilderAppSecret(app.id);
      onUpdated(result.data);
      onRotated(result.data, result.secretKey);
    } catch (requestError) {
      onError(messageFromError(requestError));
    } finally {
      setBusy("");
    }
  }

  async function setActive(next: boolean) {
    setBusy("active");
    onError("");
    try {
      const updated = await api.updateBuilderApp(app.id, { active: next });
      onUpdated(updated);
    } catch (requestError) {
      onError(messageFromError(requestError));
    } finally {
      setBusy("");
    }
  }

  async function remove() {
    setBusy("delete");
    onError("");
    try {
      await api.deleteBuilderApp(app.id);
      onDeleted(app);
    } catch (requestError) {
      onError(messageFromError(requestError));
      setBusy("");
    }
  }

  return (
    <li
      ref={cardRef}
      className={`${app.active ? "console-app-card" : "console-app-card disabled"}${highlight ? " claimed-flash" : ""}`}
    >
      <div className="console-app-row">
        <div className="console-app-main">
          <div className="console-app-title">
            <h3>{app.displayName}</h3>
            {freePlan && <span className="console-plan-badge">Free tier</span>}
            {!app.active && <span className="status">Disabled</span>}
          </div>
          <p className="console-slug">/{app.slug}</p>
          <button
            type="button"
            className="console-usage-trigger"
            onClick={() => setShowInspector((value) => !value)}
            title="Inspect this app's users and records"
          >
            <span className="console-usage">
              {usage
                ? `${usage.users} user${usage.users === 1 ? "" : "s"} · ${usage.records} record${usage.records === 1 ? "" : "s"}`
                : "…"}
              <span className="console-usage-inspect">{showInspector ? "Hide data" : "Inspect data"}</span>
            </span>
            {usage?.limits ? <UsageBars usage={usage} limits={usage.limits} /> : null}
          </button>
          {allowsAnyOrigin ? (
            <p className="console-origin-status open">
              <Globe2 aria-hidden="true" size={14} />
              <span>
                <strong>Open to any website</strong> — perfect while you build. Before
                you launch, add your domains below so other sites can&rsquo;t reuse
                your sign-up or spend your quota.
              </span>
            </p>
          ) : (
            <p className="console-origin-status locked">
              <ShieldCheck aria-hidden="true" size={14} />
              <span>
                <strong>Locked to {listedOrigins.length} site{listedOrigins.length === 1 ? "" : "s"}</strong>
                {" "}— only {listedOrigins.length === 1 ? "this origin" : "these origins"} can use this key in a browser.
              </span>
            </p>
          )}
          <div className="console-embed-line">
            <span>Add to any HTML page</span>
            <ScriptTagCopy base={window.location.origin} pk={app.publishableKey} appName={app.displayName} />
          </div>
        </div>
        <div className="console-key">
          <code>{app.publishableKey}</code>
          <button
            aria-label={`Copy publishable key for ${app.displayName}`}
            className="icon-button"
            onClick={() => void copyKey()}
            type="button"
          >
            {copied ? (
              <Check aria-hidden="true" size={16} />
            ) : (
              <Copy aria-hidden="true" size={16} />
            )}
          </button>
        </div>
      </div>
      <div className="console-app-manage">
        <label>
          Allowed browser origins
          <textarea
            onChange={(event) => setOrigins(event.target.value)}
            placeholder={"https://app.example.com\nhttps://staging.example.com"}
            rows={2}
            spellCheck={false}
            value={origins}
          />
          <small>
            One origin per line, like <code>https://myapp.com</code>. Leave empty to stay
            open to any website while you build; list your domains before launch.
          </small>
        </label>
        <div className="console-app-actions">
          <button
            className="button secondary"
            disabled={busy !== ""}
            onClick={() => void saveOrigins()}
            type="button"
          >
            {busy === "save" ? (
              <LoaderCircle aria-hidden="true" className="spin" size={15} />
            ) : savedOrigins ? (
              <Check aria-hidden="true" size={15} />
            ) : (
              <Save aria-hidden="true" size={15} />
            )}{" "}
            Save origins
          </button>
          <button
            className="button secondary"
            onClick={() => setConnectTab((value) => (value === "" ? "embed" : ""))}
            type="button"
          >
            <Code2 aria-hidden="true" size={15} /> {connectTab === "" ? "Test and connect" : "Hide"}
          </button>
          <button
            className="button secondary"
            onClick={() => setShowInspector((value) => !value)}
            type="button"
          >
            <Database aria-hidden="true" size={15} /> {showInspector ? "Hide data" : "Inspect data"}
          </button>
          <button
            aria-expanded={showOwner}
            className="button secondary"
            onClick={() => setShowOwner((value) => !value)}
            type="button"
          >
            <KeyRound aria-hidden="true" size={15} /> Owner login
          </button>
          <button
            aria-expanded={showAtlas}
            className="button secondary"
            onClick={() => setShowAtlas((value) => !value)}
            type="button"
            title="Connect your own Atlas cluster, export your data, and migrate off the shared deployment"
          >
            <GraduationCap aria-hidden="true" size={15} /> Graduate to Atlas
          </button>
          <a
            className="button secondary"
            download
            href={`/v1/builder/apps/${encodeURIComponent(app.id)}/starter.zip`}
            title="A ready-to-run starter, mstash.js client, .env template, verify script, and agent rules for this app"
          >
            <Download aria-hidden="true" size={15} /> Build kit
          </a>
          <a
            className="button secondary"
            download
            href={`/v1/builder/apps/${encodeURIComponent(app.id)}/skill.md?download=1`}
            title="Agent skill tailored to this app, for Cursor, Claude Code, or Codex"
          >
            <Sparkles aria-hidden="true" size={15} /> SKILL.md
          </a>
          <ConfirmButton
            className="button secondary danger-button"
            disabled={busy !== ""}
            confirmLabel="Rotate secret"
            onConfirm={() => void rotate()}
          >
            {busy === "rotate" ? (
              <LoaderCircle aria-hidden="true" className="spin" size={15} />
            ) : (
              <ShieldCheck aria-hidden="true" size={15} />
            )}{" "}
            Rotate secret
          </ConfirmButton>
          {app.active ? (
            <ConfirmButton
              className="button secondary danger-button"
              disabled={busy !== ""}
              confirmLabel="Disable app"
              onConfirm={() => void setActive(false)}
            >
              {busy === "active" ? (
                <LoaderCircle aria-hidden="true" className="spin" size={15} />
              ) : (
                <X aria-hidden="true" size={15} />
              )}{" "}
              Disable
            </ConfirmButton>
          ) : (
            <button
              className="button secondary"
              disabled={busy !== ""}
              onClick={() => void setActive(true)}
              type="button"
            >
              {busy === "active" ? (
                <LoaderCircle aria-hidden="true" className="spin" size={15} />
              ) : (
                <Check aria-hidden="true" size={15} />
              )}{" "}
              Enable
            </button>
          )}
          <ConfirmButton
            className="button secondary danger-button"
            disabled={busy !== ""}
            confirmLabel="Delete permanently"
            onConfirm={() => void remove()}
          >
            {busy === "delete" ? (
              <LoaderCircle aria-hidden="true" className="spin" size={15} />
            ) : (
              <Trash2 aria-hidden="true" size={15} />
            )}{" "}
            Delete app
          </ConfirmButton>
        </div>
        {showInspector && (
          <div className="console-inspector-wrap">
            <AppInspector appId={app.id} appName={app.displayName} onChanged={loadUsage} />
          </div>
        )}
        {showOwner && <OwnerLoginPanel appId={app.id} appName={app.displayName} />}
        {showAtlas && <AtlasPanel appId={app.id} appName={app.displayName} appSlug={app.slug} />}
        {connectTab !== "" && (
          <div className="console-connect">
            <div className="console-connect-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={connectTab === "embed"} className={connectTab === "embed" ? "active" : ""} onClick={() => setConnectTab("embed")}>
                Drop-in script
              </button>
              <button type="button" role="tab" aria-selected={connectTab === "run"} className={connectTab === "run" ? "active" : ""} onClick={() => setConnectTab("run")}>
                Run the loop
              </button>
              <button type="button" role="tab" aria-selected={connectTab === "ai"} className={connectTab === "ai" ? "active" : ""} onClick={() => setConnectTab("ai")}>
                Build with AI
              </button>
              <button type="button" role="tab" aria-selected={connectTab === "code"} className={connectTab === "code" ? "active" : ""} onClick={() => setConnectTab("code")}>
                Raw fetch
              </button>
            </div>
            {connectTab === "embed" ? (
              <EmbedQuickstart
                base={window.location.origin}
                pk={app.publishableKey}
                appName={app.displayName}
                originNote={
                  allowsAnyOrigin
                    ? "This app is open to any website, so the demo runs from localhost or CodePen as-is. Add your domains under Allowed browser origins before you launch."
                    : "This app only accepts its allowed origins above. Add where the page runs (for example http://localhost:5173, or https://cdpn.io for CodePen) first."
                }
              />
            ) : connectTab === "run" ? (
              <ApiLoopRunner base={window.location.origin} pk={app.publishableKey} mode="app" appName={app.displayName} />
            ) : connectTab === "ai" ? (
              <AiPromptPanel app={app} apiBase={window.location.origin} onAddOrigin={(origin) => void addAllowedOrigin(origin)} />
            ) : (
              <CopyableSnippet
                title="Raw fetch, no client"
                description="Plain fetch calls for any stack. Bearer tokens, credentials omit; the publishable key is safe in frontend code."
                code={connectSnippet}
              />
            )}
          </div>
        )}
      </div>
    </li>
  );
}

// OwnerLoginPanel shows and sets an app's owner login — the app-level admin
// account a builder signs in with inside their own app to manage its shared,
// public data. The password is write-only; the current one is never shown.
function OwnerLoginPanel({ appId, appName }: { appId: string; appName: string }) {
  const toast = useToast();
  const [emails, setEmails] = useState<string[] | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    api
      .getAppOwner(appId)
      .then((value) => {
        if (active) setEmails(value.emails);
      })
      .catch((requestError) => {
        if (active) setError(messageFromError(requestError));
      });
    return () => {
      active = false;
    };
  }, [appId]);

  const generated = (emails ?? []).filter((value) => value.endsWith("@sandbox.invalid"));
  const real = (emails ?? []).filter((value) => !value.endsWith("@sandbox.invalid"));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await api.setAppOwner(appId, { email, password });
      setEmails((await api.getAppOwner(appId)).emails);
      setPassword("");
      toast.success(`Owner login saved. Sign in to ${appName} as ${result.email}.`);
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="console-owner" aria-label="Owner login">
      <h3>
        <KeyRound aria-hidden="true" size={15} /> Owner login
      </h3>
      <p>
        The owner signs in <em>inside your app</em> to write its shared, public
        data. {emails === null ? "" : real.length > 0 ? (
          <>Current owner{real.length > 1 ? "s" : ""}: <strong>{real.join(", ")}</strong>.</>
        ) : generated.length > 0 ? (
          <>It still uses the sandbox's generated owner (<code>{generated[0]}</code>); set your own to replace it.</>
        ) : (
          "This app has no owner login yet."
        )}{" "}
        Saving an existing owner's email resets their password and signs them out everywhere.
      </p>
      <form className="profile-form console-owner-form" onSubmit={(event) => void save(event)}>
        <label>
          Owner email
          <input autoComplete="off" onChange={(event) => setEmail(event.target.value)} required type="email" value={email} />
        </label>
        <label>
          New password
          <input
            autoComplete="new-password"
            minLength={12}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="at least 12 characters"
            required
            type="password"
            value={password}
          />
        </label>
        <button className="button primary" disabled={busy || !email || password.length < 12} type="submit">
          {busy ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : <Save aria-hidden="true" size={15} />} Save owner login
        </button>
      </form>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

// AtlasPanel is the "graduate to Atlas" console action: the owner can download a
// portable export of their data any time (proof there is no lock-in), and — when
// they are ready to run on their own cluster — connect a BYO Atlas connection
// string and copy their data into it. The connection string is verified before
// it is stored, encrypted at rest, and never shown back; only the host and a
// last-verified time come back. This is the funnel: m-stash is the safest front
// door, and the door opens straight onto the customer's own Atlas.
function AtlasPanel({ appId, appName, appSlug }: { appId: string; appName: string; appSlug: string }) {
  const toast = useToast();
  const [status, setStatus] = useState<BuilderAppMongoStatus | null>(null);
  const [uri, setUri] = useState("");
  const [busy, setBusy] = useState<"" | "connect" | "disconnect" | "migrate" | "export">("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    api
      .builderAppMongoStatus(appId)
      .then((value) => {
        if (active) setStatus(value);
      })
      .catch((requestError) => {
        if (active) setError(messageFromError(requestError));
      });
    return () => {
      active = false;
    };
  }, [appId]);

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy("connect");
    setError("");
    try {
      setStatus(await api.setBuilderAppMongo(appId, uri.trim()));
      setUri("");
      toast.success(`${appName} is now connected to your Atlas cluster.`);
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setBusy("");
    }
  }

  async function disconnect() {
    setBusy("disconnect");
    setError("");
    try {
      setStatus(await api.clearBuilderAppMongo(appId));
      toast.success("Disconnected from your Atlas cluster.");
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setBusy("");
    }
  }

  async function migrate() {
    setBusy("migrate");
    setError("");
    try {
      const result = await api.migrateBuilderAppMongo(appId);
      const total = Object.values(result.copied).reduce((sum, count) => sum + count, 0);
      toast.success(`Copied ${total} document${total === 1 ? "" : "s"} into ${result.database}.`);
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setBusy("");
    }
  }

  async function exportData() {
    setBusy("export");
    setError("");
    try {
      await api.downloadBuilderAppExport(appId, `${appSlug}-export.jsonl`);
    } catch (requestError) {
      setError(messageFromError(requestError));
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="console-owner" aria-label="Graduate to Atlas">
      <h3>
        <GraduationCap aria-hidden="true" size={15} /> Graduate to Atlas
      </h3>
      <p>
        Your data lives in MongoDB today and it is always yours. Download a
        portable copy any time, or connect your own Atlas cluster and copy your
        data into it — no lock-in, no rewrite.
      </p>
      <div className="console-app-actions">
        <button className="button secondary" disabled={busy !== ""} onClick={() => void exportData()} type="button">
          {busy === "export" ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : <Download aria-hidden="true" size={15} />} Export data
        </button>
      </div>
      {status?.configured ? (
        <>
          <p>
            Connected to <strong>{status.host || "your Atlas cluster"}</strong>
            {status.verifiedAt ? <> · verified {displayDate(status.verifiedAt)}</> : null}.
          </p>
          <div className="console-app-actions">
            <button className="button primary" disabled={busy !== ""} onClick={() => void migrate()} type="button">
              {busy === "migrate" ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : <Database aria-hidden="true" size={15} />} Copy data to Atlas
            </button>
            <ConfirmButton className="button secondary danger-button" disabled={busy !== ""} confirmLabel="Disconnect" onConfirm={() => void disconnect()}>
              {busy === "disconnect" ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : <X aria-hidden="true" size={15} />} Disconnect
            </ConfirmButton>
          </div>
        </>
      ) : (
        <form className="profile-form console-owner-form" onSubmit={(event) => void connect(event)}>
          <label>
            Atlas connection string
            <input
              autoComplete="off"
              onChange={(event) => setUri(event.target.value)}
              placeholder="mongodb+srv://user:pass@cluster.mongodb.net"
              spellCheck={false}
              type="password"
              value={uri}
            />
            <small>Verified before it is saved, encrypted at rest, and never shown again.</small>
          </label>
          <button className="button primary" disabled={busy !== "" || uri.trim() === ""} type="submit">
            {busy === "connect" ? <LoaderCircle aria-hidden="true" className="spin" size={15} /> : <GraduationCap aria-hidden="true" size={15} />} Connect cluster
          </button>
        </form>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

// UsageBars draws how close an app is to each of its plan limits. A zero limit
// means unlimited, so that bar is omitted.
function UsageBars({ usage, limits }: { usage: BuilderAppUsage; limits: AppLimits }) {
  const bars: { label: string; used: number; cap: number }[] = []
  if (limits.maxUsers > 0) bars.push({ label: "Users", used: usage.users, cap: limits.maxUsers })
  if (limits.maxRecordsPerNamespace > 0) bars.push({ label: "Records", used: usage.records, cap: limits.maxRecordsPerNamespace })
  if (bars.length === 0) return null
  return (
    <div className="console-usage-bars">
      {bars.map((bar) => {
        const pct = Math.min(100, Math.round((bar.used / bar.cap) * 100))
        return (
          <div className="console-usage-bar" key={bar.label}>
            <span className="console-usage-bar-label">
              {bar.label} <strong>{bar.used}</strong> / {bar.cap}
            </span>
            <span className="console-usage-track">
              <span className={`console-usage-fill${pct >= 90 ? " near" : ""}`} style={{ width: `${pct}%` }} />
            </span>
          </div>
        )
      })}
    </div>
  );
}

function Wordmark() {
  return (
    <img
      src="/m-stash-logo.png"
      alt="m-stash"
      width={1015}
      height={226}
      className="wordmark-img"
    />
  );
}

function PublicLayout({ children }: { children: React.ReactNode }) {
  const location = useLocation();

  // React Router doesn't scroll to #hash targets on its own; do it here so the
  // "Try it live" nav link lands on the runner on any public page.
  useEffect(() => {
    if (!location.hash) return;
    const id = location.hash.slice(1);
    const target = document.getElementById(id);
    if (target) {
      requestAnimationFrame(() => target.scrollIntoView({ behavior: "smooth", block: "start" }));
    }
  }, [location.pathname, location.hash]);

  return (
    <div className="public-shell">
      <header className="public-header">
        <Link className="wordmark" to="/discover">
          <Wordmark />
        </Link>
        <nav>
          <Link className="nav-accent" to="/discover#try-live">
            Try it live
          </Link>
          <Link to="/vibe">Vibe</Link>
          <Link to="/tutorials">Tutorials</Link>
          <Link to="/guide">For builders</Link>
          <Link to="/public">Live demo</Link>
          <Link to="/console">Console</Link>
          <a
            className="button secondary small-button"
            href="https://github.com/ranfysvalle02/m-stash/blob/main/quickstart.md"
            rel="noreferrer"
            target="_blank"
          >
            Quickstart <ArrowUpRight aria-hidden="true" size={15} />
          </a>
        </nav>
      </header>
      {children}
      <footer className="public-footer">
        <Link className="wordmark" to="/discover">
          <Wordmark />
        </Link>
        <nav aria-label="Help and policies">
          <Link to="/guide">How it works</Link>
          <Link to="/tutorials">Tutorials</Link>
          <Link to="/faq">FAQ</Link>
          <Link to="/privacy">Privacy Policy</Link>
        </nav>
        <a className="mongo-badge" href="https://www.mongodb.com/atlas" rel="noreferrer" target="_blank">
          <svg aria-hidden="true" fill="currentColor" height="15" viewBox="0 0 24 24" width="15">
            <path d="M12.2 1.5c-.2.9-.6 1.6-1.2 2.4C8.6 6.7 6.4 9.4 6.4 13.2c0 3.6 2.4 6.3 5 7.3l.3 2h1l.3-2c2.6-1 5-3.7 5-7.3 0-4-2.5-7-5.8-11.7Zm.3 17.7-.3 1.4-.3-1.4V8.8l.3-.6.3.6v10.4Z" />
          </svg>
          Runs on MongoDB
        </a>
        <p>Stash it. ’Stache it. — application data, owned by design.</p>
      </footer>
    </div>
  );
}

// The operator control plane is lazy-loaded so its weight (and the API-loop
// runner it embeds) never lands in the public bundle for ordinary visitors.
const OperatorConsole = lazy(() => import("./admin/OperatorConsole"));

// The recipe launchpad and /discover strip are lazy-loaded so their lucide
// glyphs and card markup stay out of the critical path until a visitor reaches
// the lab or the discover page.
const RecipeLaunchpad = lazy(() => import("./vibe/RecipeLaunchpad"));
const RecipeStrip = lazy(() => import("./vibe/RecipeStrip"));

const LazyMarkdown = lazy(() => import("./Markdown"));
function Markdown({ content }: { content: string }) {
  return (
    <Suspense fallback={<div className="markdown-loading" aria-hidden="true" />}>
      <LazyMarkdown content={content} />
    </Suspense>
  );
}
function Avatar({ name, url }: { name: string; url?: string }) {
  return url ? (
    <img alt="" className="avatar profile-avatar" src={url} />
  ) : (
    <span className="avatar profile-avatar">{initials(name)}</span>
  );
}
function LoadingPage() {
  return (
    <main className="loading-page">
      <LoaderCircle aria-label="Loading" className="spin" size={26} />
    </main>
  );
}
function LoadingRows() {
  return (
    <div className="loading-rows" aria-label="Loading data">
      <span />
      <span />
      <span />
    </div>
  );
}
function StatePage({ title, detail }: { title: string; detail: string }) {
  return (
    <main className="state-page">
      <h1>{title}</h1>
      <p>{detail}</p>
      <Link className="button secondary" to="/discover">
        Back to m-stash
      </Link>
    </main>
  );
}
function NotFoundPage() {
  return (
    <PublicLayout>
      <StatePage
        title="This page shaved."
        detail="Nothing’s stashed at this address — let’s get you back."
      />
    </PublicLayout>
  );
}
function initials(name: string) {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0])
      .join("")
      .toUpperCase() || "M"
  );
}
function displayDate(value: string) {
  return new Intl.DateTimeFormat("en", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date(value));
}
function messageFromError(error: unknown) {
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}

export default App;
