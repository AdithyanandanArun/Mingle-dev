/** Personal access to this host over Tailscale Serve. */
export type RemoteAccessState =
  | { state: 'off' | 'starting' | 'client' }
  | { state: 'on'; url: string; login: string }
  | { state: 'error'; message: string; restoreOnStartup?: boolean; retrying?: boolean };
