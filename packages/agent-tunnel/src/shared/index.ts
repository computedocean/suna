export {
  deriveSigningKey,
  signMessage,
  verifyMessageSignature,
  generateToken,
  hashToken,
  timingSafeStringEqual,
} from './crypto';

export type {
  JsonRpcRequest,
  JsonRpcSuccessResponse,
  JsonRpcErrorResponse,
  JsonRpcError,
  JsonRpcResponse,
  JsonRpcNotification,
  JsonRpcMessage,
  SignedJsonRpcRequest,
  SignedJsonRpcNotification,
  PendingRPC,
  TunnelRpcParams,
  RelayRpcOptions,
  AgentInfo,
  TunnelRelayEvents,
  TunnelRelayConfig,
  HeartbeatConfig,
  TunnelServerConfig,
  TunnelAuthMessage,
  AuthResult,
  AuthRefusal,
  TunnelCapability,
  TunnelMethod,
  TunnelErrorCodeValue,
} from './types';

export { CREDENTIAL_EXPIRED_CLOSE_REASON, TunnelErrorCode, TunnelMethods } from './types';
export {
  capabilityForMethod,
  normalizeDesktopCall,
  isTunnelCapability,
  operationForMethod,
  shellCommandAllowed,
  validateTunnelPermissionScope,
} from './permissions';
export type { PermissionScopeValidationResult } from './permissions';

export { validateFilesystemParams } from './filesystem-validation';
