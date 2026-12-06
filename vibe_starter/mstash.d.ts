// Type declarations for mstash.js — the zero-dependency m-stash client.
//
// Keep this file next to mstash.js and TypeScript picks it up automatically:
//
//   import { createClient } from "./mstash.js";
//   type Note = { body: string };
//   const stash = createClient({ api: "https://…", app: "pk_…" });
//   const { data } = await stash.me.get<Note>("notes", "first");
//   data.data?.body; // string | undefined

/** Who can read a record. `authenticated` (any signed-in user) is for shared records only. */
export type Visibility = "private" | "authenticated" | "public";

/** Free-form JSON stored on a record under `data`. */
export type RecordData = Record<string, unknown>;

export interface User {
  id: string;
  email: string;
  role: string;
  /** Whether the email address was proven by a link. A signal, never required to sign in. */
  emailVerified?: boolean;
  emailVerifiedAt?: string;
  createdAt: string;
}

export interface Namespace {
  id: string;
  slug: string;
  kind: "personal" | "shared";
  displayName: string;
  bio?: string;
  avatarURL?: string;
  isPublic: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A full record, as returned by `get`, `create`, `update`, and `increment`. */
export interface Resource<T extends RecordData = RecordData> {
  id: string;
  namespaceId: string;
  creatorId: string;
  type: string;
  slug: string;
  title: string;
  summary?: string;
  content?: string;
  data?: T;
  visibility: Visibility;
  createdAt: string;
  updatedAt: string;
}

/**
 * A list entry. By default lists omit `content` and `data`; request them with
 * `include`/`select`. `score` is present on `q` (full-text) results.
 */
export interface ResourcePreview<T extends RecordData = RecordData> {
  id: string;
  type: string;
  slug: string;
  title: string;
  summary?: string;
  visibility: Visibility;
  /** Present only when requested via `include: ["data"]` or `select`. */
  data?: Partial<T>;
  /** Present only when requested via `include: ["content"]`. */
  content?: string;
  /** Full-text relevance score; present only on `q` searches. */
  score?: number;
  createdAt: string;
  updatedAt: string;
}

/** A record served anonymously. Ownership and visibility are not exposed. */
export interface PublicResource<T extends RecordData = RecordData> {
  type: string;
  slug: string;
  title: string;
  summary?: string;
  content?: string;
  data?: T;
  createdAt: string;
  updatedAt: string;
}

export interface PublicResourcePreview<T extends RecordData = RecordData> {
  type: string;
  slug: string;
  title: string;
  summary?: string;
  /** Present only when requested via `include: ["data"]` or `select`. */
  data?: Partial<T>;
  /** Present only when requested via `include: ["content"]`. */
  content?: string;
  /** Full-text relevance score; present only on `q` searches. */
  score?: number;
  createdAt: string;
  updatedAt: string;
}

export interface PublicProfile {
  slug: string;
  displayName: string;
  bio?: string;
  avatarURL?: string;
}

/** The author stamped on each feed entry. */
export interface FeedAuthor {
  slug: string;
  displayName: string;
  avatarURL?: string;
}

/** One public record in the cross-user feed. */
export interface FeedItem {
  type: string;
  slug: string;
  title: string;
  summary?: string;
  author: FeedAuthor;
  createdAt: string;
  updatedAt: string;
}

/** The result of a reaction toggle. */
export interface ReactionResult {
  data: {
    kind: string;
    count: number;
    reacted: boolean;
  };
}

export interface ResourceInput<T extends RecordData = RecordData> {
  /** URL-safe id, unique per type. Required on create; ignored on update (the path wins). */
  slug?: string;
  title: string;
  summary?: string;
  content?: string;
  data?: T;
  visibility: Visibility;
}

export interface Single<T> {
  data: T;
}

/** A live change delivered by `watch`. `kind` is `created`, `updated`, or `removed`. */
export interface RealtimeEvent {
  /** The SSE event name, mirroring `kind`. */
  event: string;
  kind: "created" | "updated" | "removed";
  id: string;
  type: string;
  slug: string;
  visibility: Visibility;
  occurredAt: string;
}

export interface WatchHandlers {
  /** Called for each change. */
  onEvent?: (event: RealtimeEvent) => void;
  /** Called once the stream is open. */
  onOpen?: () => void;
  /** Called on a connection or HTTP error (not on a clean `close()`). */
  onError?: (error: unknown) => void;
  /** Close the stream when this signal aborts, in addition to the returned handle. */
  signal?: AbortSignal;
}

/** A handle to an open `watch` stream. */
export interface WatchHandle {
  /** Stop the stream. Does not trigger `onError`. */
  close(): void;
}

export interface Page<T> {
  data: T[];
  page: {
    limit: number;
    /** Pass to the next `list` call; `null` on the last page. */
    nextCursor: string | null;
  };
}

/** A filter value. Only strings, numbers, and booleans are accepted. */
export type FilterScalar = string | number | boolean;

/** The allowlisted comparison operators usable inside a filter. */
export interface FilterOperators {
  $eq?: FilterScalar;
  $ne?: FilterScalar;
  $gt?: FilterScalar;
  $gte?: FilterScalar;
  $lt?: FilterScalar;
  $lte?: FilterScalar;
  $in?: FilterScalar[];
  $nin?: FilterScalar[];
  $not?: FilterOperators;
}

/**
 * A safe, allowlisted query filter. Fields are `data.*` or one of
 * `slug`/`visibility`/`createdAt`/`updatedAt`; a filter can only ever narrow the
 * caller's existing scope, never widen it.
 */
export interface ResourceFilter {
  $and?: ResourceFilter[];
  $or?: ResourceFilter[];
  [field: string]: FilterScalar | FilterOperators | ResourceFilter[] | undefined;
}

export interface ListOptions {
  limit?: number;
  cursor?: string | null;
  /** Allowlisted filter object (or pre-serialized JSON string) narrowing the list. */
  filter?: ResourceFilter | string;
  /** Full-text query across title, summary, and content. Results carry `score`. */
  q?: string;
  /** Sort by an allowlisted field; prefix with `-` for descending. Returns one ranked page (null cursor). */
  sort?: string;
  /** Return `{ data: { count } }` instead of a page of records. */
  count?: boolean;
  /** Include full `data` and/or `content` on each entry. */
  include?: Array<"data" | "content"> | string;
  /** Return only these `data.*` subfields on each entry. */
  select?: string[] | string;
  /** Natural-language semantic search (me/shared only; requires the feature enabled server-side). */
  semantic?: string;
}

/** The shape returned when `list` is called with `count: true`. */
export interface CountResult {
  data: { count: number };
}

export interface SignupInput {
  email: string;
  password: string;
  /** 3–32 lowercase letters, numbers, `-` or `_`. Immutable once claimed. */
  username: string;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface SignupResult {
  token: string;
  user: User;
  namespace: Namespace;
}

export interface LoginResult {
  token: string;
  user: User;
}

export interface EmailVerificationRequestInput {
  /** Omit to resend to the signed-in user. */
  email?: string;
  /** Where the link lands (must be an allowed origin); defaults to this deployment's hosted page. */
  redirectUrl?: string;
}

export interface EmailVerificationRequestResult {
  sent: boolean;
  alreadyVerified?: boolean;
  message?: string;
}

export interface EmailVerificationConfirmResult {
  verified: boolean;
  user: User;
}

export interface PasswordResetRequestInput {
  email: string;
  redirectUrl?: string;
}

export interface PasswordResetRequestResult {
  sent: boolean;
  message: string;
}

export interface PasswordResetConfirmInput {
  token: string;
  password: string;
}

export interface PasswordResetConfirmResult {
  reset: boolean;
}

export interface ResourceClient<WriteResult = never> {
  list<T extends RecordData = RecordData>(
    type: string,
    options: ListOptions & { count: true },
  ): Promise<CountResult>;
  list<T extends RecordData = RecordData>(
    type: string,
    options?: ListOptions,
  ): Promise<Page<ResourcePreview<T>>>;
  get<T extends RecordData = RecordData>(type: string, slug: string): Promise<Single<Resource<T>>>;
  create<T extends RecordData = RecordData>(
    type: string,
    record: ResourceInput<T> & { slug: string },
  ): Promise<Single<Resource<T>>>;
  update<T extends RecordData = RecordData>(
    type: string,
    slug: string,
    record: ResourceInput<T>,
  ): Promise<Single<Resource<T>>>;
  /** Update the record if it exists, otherwise create it at `slug`. Atomic (PUT ?upsert=1). */
  save<T extends RecordData = RecordData>(
    type: string,
    slug: string,
    record: ResourceInput<T>,
  ): Promise<Single<Resource<T>>>;
  /**
   * Atomically add `by` (default 1) to a numeric field. `field` may be `"likes"` or `"data.likes"`.
   * Never read-modify-write a counter.
   */
  increment<T extends RecordData = RecordData>(
    type: string,
    slug: string,
    field: string,
    by?: number,
  ): Promise<Single<Resource<T>> | WriteResult>;
  /** Set the given `data.*` fields (keys may omit the `data.` prefix); other fields are untouched. */
  merge<T extends RecordData = RecordData>(
    type: string,
    slug: string,
    fields: Record<string, unknown>,
  ): Promise<Single<Resource<T>> | WriteResult>;
  /** Remove the given `data.*` fields. */
  unset<T extends RecordData = RecordData>(
    type: string,
    slug: string,
    fields: string | string[],
  ): Promise<Single<Resource<T>> | WriteResult>;
  /** Flip a boolean `data.*` field (a missing or non-boolean value coerces to a boolean first). */
  toggle<T extends RecordData = RecordData>(
    type: string,
    slug: string,
    field: string,
  ): Promise<Single<Resource<T>> | WriteResult>;
  /** Add a scalar to a `data.*` array if absent (set semantics). */
  addToSet<T extends RecordData = RecordData>(
    type: string,
    slug: string,
    field: string,
    value: FilterScalar,
  ): Promise<Single<Resource<T>> | WriteResult>;
  /** Remove a scalar from a `data.*` array. */
  pull<T extends RecordData = RecordData>(
    type: string,
    slug: string,
    field: string,
    value: FilterScalar,
  ): Promise<Single<Resource<T>> | WriteResult>;
  /** Append a scalar to a `data.*` array, keeping only the newest `max` entries (default 100). */
  push<T extends RecordData = RecordData>(
    type: string,
    slug: string,
    field: string,
    value: FilterScalar,
    max?: number,
  ): Promise<Single<Resource<T>> | WriteResult>;
  /** Resolves to `null` (HTTP 204). */
  remove(type: string, slug: string): Promise<null>;
  /**
   * Stream live changes for this scope over Server-Sent Events. Pass handlers or
   * a bare `onEvent` function; the returned handle's `close()` stops the stream.
   * Requires realtime to be enabled server-side (otherwise the request 503s and
   * `onError` fires). The token rides in the `Authorization` header, not the URL.
   */
  watch(handlers?: WatchHandlers | ((event: RealtimeEvent) => void)): WatchHandle;
}

export interface PublicClient {
  /** Public shared records of one type. `semantic` is ignored here (public search is text only). */
  list<T extends RecordData = RecordData>(
    type: string,
    options: ListOptions & { count: true },
  ): Promise<CountResult>;
  list<T extends RecordData = RecordData>(
    type: string,
    options?: ListOptions,
  ): Promise<Page<PublicResourcePreview<T>>>;
  /** One public shared record. */
  get<T extends RecordData = RecordData>(type: string, slug: string): Promise<Single<PublicResource<T>>>;
  /** One public record from a user's personal space. */
  user<T extends RecordData = RecordData>(
    username: string,
    type: string,
    slug: string,
  ): Promise<Single<PublicResource<T>>>;
  /** A user's public records of one type. */
  user(username: string, type: string): Promise<Page<PublicResourcePreview>>;
  /** The cross-user feed of public records of one type, newest first, stamped with each author. */
  feed(type: string, options?: ListOptions): Promise<Page<FeedItem>>;
}

/** The shared-namespace client: a resource client plus idempotent reactions. */
export interface SharedResourceClient extends ResourceClient<null> {
  /** Add the current user's reaction of `kind` (idempotent). */
  react(type: string, slug: string, kind: string): Promise<ReactionResult>;
  /** Remove the current user's reaction of `kind` (idempotent). */
  unreact(type: string, slug: string, kind: string): Promise<ReactionResult>;
}

export interface MStashClient {
  /** The current bearer token, or `null` when signed out. */
  readonly token: string | null;
  setToken(next: string | null | undefined): void;
  /**
   * Calls `listener` whenever `token` changes (`signup`, `login`, `logout`, `setToken`).
   * Returns an unsubscribe function, matching React's `useSyncExternalStore` and Vue lifecycle cleanup.
   */
  subscribe(listener: (token: string | null) => void): () => void;
  /** Creates the account and keeps its token on this client. */
  signup(input: SignupInput): Promise<SignupResult>;
  /** Signs in and keeps the token on this client. */
  login(input: LoginInput): Promise<LoginResult>;
  /** Forgets the token locally. */
  logout(): void;
  /**
   * Mails a single-use verification link (`ev_…`, 24 hours). With `email` it is anonymous and
   * always answers generically; without, it resends to the signed-in user (`alreadyVerified`
   * when there is nothing to do). Rejects with 503 when the deployment has no email transport.
   * Verification never gates sign-in.
   */
  requestEmailVerification(input?: EmailVerificationRequestInput): Promise<EmailVerificationRequestResult>;
  /** Redeems the `token` query parameter from a verification link. */
  confirmEmailVerification(input: { token: string }): Promise<EmailVerificationConfirmResult>;
  /**
   * Mails a single-use reset link (`pr_…`, 1 hour). Always answers generically, so it never
   * reveals whether the account exists. Rejects with 503 when email is not configured.
   */
  requestPasswordReset(input: PasswordResetRequestInput): Promise<PasswordResetRequestResult>;
  /** Sets a new password (12–72 characters) from a reset link's `token`; also verifies the email and ends every session. */
  confirmPasswordReset(input: PasswordResetConfirmInput): Promise<PasswordResetConfirmResult>;
  /** The signed-in user's own records. */
  me: ResourceClient;
  /**
   * App-wide records. Any signed-in user reads; the app owner or a secret key writes.
   * With a secret key, `increment` resolves to `null` because the key cannot read.
   * Also exposes idempotent per-user `react` / `unreact`.
   */
  shared: SharedResourceClient;
  /** Anonymous reads; no login needed. */
  public: PublicClient;
}

export interface ClientOptions {
  /** Your m-stash deployment origin, such as `https://m-stash.com`. */
  api: string;
  /** The app's publishable key (`pk_…`). Safe in browser code. */
  app: string;
  /** A bearer token to start with. On a server this may be the secret key (`sk_…`); never ship that to a browser. */
  token?: string | null;
  /** Keep user tokens across reloads in `sessionStorage` or `localStorage`. Off by default; SSR-safe. */
  persist?: "session" | "local" | null;
  /** Custom fetch, such as for tests or older runtimes. Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch;
}

export declare function createClient(options: ClientOptions): MStashClient;

/** `window.mStash` from `/mstash-embed.js`: the full client plus the original embed method names. */
export interface EmbedClient extends MStashClient {
  savePersonal<T extends RecordData = RecordData>(
    type: string,
    record: ResourceInput<T> & { slug: string },
  ): Promise<Single<Resource<T>>>;
  updatePersonal<T extends RecordData = RecordData>(
    type: string,
    slug: string,
    record: ResourceInput<T>,
  ): Promise<Single<Resource<T>>>;
  getPersonal<T extends RecordData = RecordData>(type: string, slug: string): Promise<Single<Resource<T>>>;
  getShared<T extends RecordData = RecordData>(type: string, slug: string): Promise<Single<Resource<T>>>;
  getPublicShared<T extends RecordData = RecordData>(type: string, slug: string): Promise<Single<PublicResource<T>>>;
}

export interface EmbedOptions {
  /** Defaults to the origin the embed script was loaded from. */
  apiUrl?: string;
  /** The app's publishable key (`pk_…`). */
  appKey: string;
  /** A user bearer token to start with. Never a secret key. */
  token?: string | null;
  /** Keep the token across reloads in `sessionStorage` or `localStorage`. Off by default. */
  persist?: "session" | "local" | null;
}

declare global {
  interface Window {
    /** Configured from the embed `<script>` tag; `null` when its `data-app-key` is missing or invalid. */
    mStash: EmbedClient | null;
    MStashClient: new (options: EmbedOptions) => EmbedClient;
    MStashError: typeof MStashError;
  }
}

export declare class MStashError extends Error {
  constructor(status: number, body: unknown);
  name: "MStashError";
  /** HTTP status code, or `0` when the request never got a response (offline, or blocked by CORS). */
  status: number;
  /** Parsed error body, usually `{ error: string }`; `code` is `"network_error"` when `status` is 0. */
  body: { error?: string; code?: string; [key: string]: unknown } | null;
}
