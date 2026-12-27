import type { Group, LedgerMember, User } from '@prisma/client';

declare global {
  namespace Express {
    interface Request {
      auth?: {
        user: User;
        group: Group;
        /// The caller's Ledger+ membership. Present on every authenticated request - requireAuth()
        /// rejects a user who is not a Ledger+ member, or whose membership is suspended.
        member: LedgerMember;
        groupId: string;
        /// What kind of account this is, from the workspace recorded at creation. Never inferred.
        workspaceType: 'individual' | 'partnership';
        tokenHash: string;
        /// public.Session id behind the bearer token.
        sessionId: string;
        /// True for a session opened by support impersonation; such sessions cannot write.
        readOnly: boolean;
        impersonatedBy: string | null;
        /// Always 'full': a session that could only set up a passkey (an earlier design) is refused.
        scope: 'full';
        /// How the session was opened ('pin', 'register', 'impersonation').
        authMethod: string;
        /// When this session's PIN was last entered (sign-in, unlock); sensitive changes need it recent.
        reauthAt: Date | null;
      };
    }
  }
}

export {};
