/**
 * Domain enums for the cursor-protocol layer.
 *
 * Only constants with live consumers remain here; the legacy pi-extension
 * credential/provider constants were removed with the extension entry they
 * served (2026-11-28 cleanup of the pre-refactor wiring).
 */

/** Reasoning effort levels recognized by Pi AI. */
export type PiThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

/** Wire protocol drift signal categories. */
export enum DriftKind {
  ServerMessage = "server_message",
  InteractionUpdate = "interaction_update",
  KvMessage = "kv_message",
  InteractionQuery = "interaction_query",
  ExecMessage = "exec_message",
  UnknownFields = "unknown_fields",
}

export type DriftKindType = `${DriftKind}`;

/** Classified bridge exit and transport failure types. */
export enum TransportFailureKind {
  ConnectTimeout = "connect_timeout",
  SocketTimeout = "socket_timeout",
  ConnectionReset = "connection_reset",
  Goaway = "goaway",
  BridgeCrash = "bridge_crash",
  UpstreamSilence = "upstream_silence",
  UpstreamInternal = "upstream_internal",
  Authentication = "authentication",
  RateLimit = "rate_limit",
  ProtocolDrift = "protocol_drift",
  InvalidRequest = "invalid_request",
  Unknown = "unknown",
}

export type TransportFailureKindType = `${TransportFailureKind}`;

/** Connect RPC framing flags. */
export enum ConnectFlag {
  None = 0,
  EndStream = 0b00000010,
}
