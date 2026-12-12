export function redactVersionFields(item: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  if (!Array.isArray(item.versions)) return item;
  return {
    ...item,
    versions: item.versions.map((version) => {
      if (!version || typeof version !== "object" || Array.isArray(version)) return version;
      const safe = { ...(version as Record<string, unknown>) };
      for (const field of fields) delete safe[field];
      return safe;
    }),
  };
}
