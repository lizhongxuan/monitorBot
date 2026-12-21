// A wall-clock field carries no zone. The operation defines which zone it uses.
export const validDailyTime = (v: unknown): v is string =>
  typeof v === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v);
