// D5 撤回卡: what GET /chats/:id/revoke-cards returns and the card shows.
export interface RevokeItemView {
  key: string;
  /** One plain line, e.g. 「报表格式」从「Excel」改成「CSV」. */
  what: string;
  by: "you" | "moni";
  at: string;
  /** Set when revoking changes alert results (D4); the card is then the confirmation card. */
  effect: string | null;
  /** When this change was revoked (on this card or another one). */
  revokedAt?: string | null;
  /** Changed again since the card was made: it can no longer be revoked from this card. */
  gone?: boolean;
  /** D3: an answer moni gave a sub-Bot. Revoking it means writing the right answer (sent as `answer`). */
  proxy?: { question: string };
}

export interface RevokeCardView {
  id: string;
  turnId: string;
  status: "OPEN" | "REVOKED" | "DECLINED" | "SUPERSEDED";
  picked: string | null;
  createdAt: string;
  items: RevokeItemView[];
  /** The revoke this card made, for 「恢复」. */
  revocation?: { id: string; status: "REVOKED" | "RESTORED"; changeClass: "result_preserving" | "alert.criteria.change" } | null;
}

export const NOTHING_TO_REVOKE = "最近没有能撤回的改动。要改什么，直接告诉我。";
export const REVOKE_PROMPT = "撤回哪一次改动？";
