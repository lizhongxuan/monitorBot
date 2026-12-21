// Compatibility reader for the old combined Markdown document.
// Unstructured style instructions (including chat edits) stay verbatim.
export interface Identity {
  role: string;
  tone: string;
  signature: string;
  style: string;
}

export function identityBody(value: Identity) {
  const lines = [
    value.role.trim() && "- 角色 · " + value.role.trim(),
    value.tone.trim() && "- 语气 · " + value.tone.trim(),
    value.signature.trim() && "- 签名 · " + value.signature.trim(),
  ].filter(Boolean);
  if (!lines.length) return value.style.trim();
  return ["# IDENTITY.md", ...lines, "", value.style.trim()].join("\n").trim();
}

export function readIdentity(text: string): Identity {
  const original = { role: "", tone: "", signature: "", style: text };
  const lines = text.split("\n");
  if (lines.shift() !== "# IDENTITY.md") return original;
  const take = (prefix: string) => (lines[0]?.startsWith(prefix) ? lines.shift()!.slice(prefix.length) : "");
  const value = {
    role: take("- 角色 · "),
    tone: take("- 语气 · "),
    signature: take("- 签名 · "),
    style: lines.join("\n").trim(),
  };
  return identityBody(value) === text ? value : original;
}

// Only a byte-for-byte match with the old editor format can be split.
// Once the two documents are stored, even a literal "# IDENTITY.md" in the style is ordinary text.
export function botDocuments<T extends {voice: string; identity: string | null}>(row: T) {
  if (row.identity != null) return {...row, identity:row.identity};
  const legacy = readIdentity(row.voice);
  const header = identityBody({...legacy, style:""});
  return {...row, identity:header ? header.slice("# IDENTITY.md\n".length) : "", voice:legacy.style};
}
