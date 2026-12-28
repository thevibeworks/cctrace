// Client plugin layer: one self-describing module per traced client.
// The mitm capture core is client-agnostic — TLS interception + the combined
// CA bundle (#17) work for any CLI that honors HTTPS_PROXY and the standard
// cert env vars. What differs per client is how to find the binary and what
// its wire traffic means; both live here, so adding a client is one new file
// plus a registry entry — zero core edits.

/**
 * Declarative wire knowledge for one client. JSON-safe by design (string
 * prefixes, no regexes or functions): the merged tables are embedded into
 * the web UI page as data, the same way META/__PAIRS__ are.
 */
export interface ClientWire {
  /**
   * How the product writes its own name — "Kimi Code", not "kimi". The
   * selector word stays lowercase everywhere it is typed (argv, `ps`
   * columns, pair.client); this is what a surface that LABELS a run shows,
   * and it travels with the plugin so a new client names itself once.
   */
  label: string;
  /** Model-call wire shape: Anthropic /v1/messages vs OpenAI Responses. */
  dialect: "anthropic" | "openai";
  /** Host suffixes that are this client's own infrastructure. */
  firstPartyHosts: string[];
  /**
   * "host/path-prefix" -> category pins, first match wins. Applied after the
   * shape-first rules in categorizeUrl, before the first-party fallback.
   * Includes third-party analytics hosts the client is known to call
   * (mixpanel, otlp): they pin to telemetry so `purge --drop telemetry`
   * can sweep them.
   */
  hostCategories: Array<[string, string]>;
  /** Request header carrying the session id ("" = Anthropic body metadata). */
  sessionHeader: string;
  /**
   * Request BODY field carrying the session id, for clients that send it in
   * the payload instead of a header (kimi: prompt_cache_key). Checked after
   * sessionHeader. A "session_<uuid>" value yields the bare uuid.
   */
  sessionBodyField?: string;
  /** Request header naming the account, for clients that do not send it in the
   * Anthropic body metadata (account.ts). */
  accountHeader?: string;
  /** Request header carrying the thread/conversation id. */
  threadHeader: string;
  /**
   * Model-provider host suffixes a MULTI-PROVIDER client routes model calls
   * to (opencode: the catalog fans out to whichever provider the chosen
   * model belongs to). Enrolled for interception like firstPartyHosts, but
   * NOT first-party for categorization — their model calls categorize by
   * wire shape, everything else follows the normal rules. List only
   * single-purpose LLM API hosts: decrypting one can only capture model
   * traffic, so unconditional enrollment can't over-capture.
   */
  providerHosts?: string[];
}

export interface ClientPlugin {
  /** Selector word on the CLI: `cctrace codex -- ...` */
  name: string;
  /** Executable name for the $PATH fallback. */
  bin: string;
  /** Well-known install locations, tried before $PATH. */
  candidates: (home: string) => string[];
  /** Shown when the binary can't be found. */
  installHint: string;
  wire: ClientWire;
  /**
   * Extra hosts to MITM-enroll, discovered from the client's own config
   * (codex: model_providers base_url in config.toml). Runtime-only — never
   * part of the JSON-safe wire table. Must be fail-soft: an absent or
   * broken config returns [].
   */
  configHosts?: (env: Record<string, string | undefined>) => string[];
}

/** Back-compat alias — pre-plugin code imported ClientProfile. */
export type ClientProfile = ClientPlugin;
