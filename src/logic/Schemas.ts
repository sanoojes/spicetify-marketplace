type SafeParseResult<T> = { success: true; data: T } | { success: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isValidUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function parseAuthors(value: unknown): { name: string; url: string }[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const authors: { name: string; url: string }[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const name = parseNonEmptyString(entry.name);
    if (!name) continue;
    const url = isValidUrl(entry.url) ? entry.url : `https://github.com/${name}`;
    authors.push({ name, url });
  }
  return authors;
}

function parseTags(value: unknown): string[] | undefined {
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((tag) => typeof tag === "string")) return value;
  return undefined;
}

function parseStringArray(value: unknown): string[] | undefined {
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  return undefined;
}

function parseNullableString(value: unknown): { ok: true; value: string } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, value: "" };
  if (typeof value === "string") return { ok: true, value };
  return { ok: false };
}

export type ParsedManifest = Record<string, unknown> & {
  name: string;
  description: string;
  main?: string;
  usercss?: string;
  authors: { name: string; url: string }[];
  preview: string;
  readme: string;
  tags: string[];
  branch?: string;
  schemes?: string;
  include?: string[];
};

export type ParsedStoredCardItem = Record<string, unknown> & {
  title: string;
  user?: string;
  authors?: { name: string; url: string }[];
  tags?: string[];
};

function setOptional<T extends Record<string, unknown>, K extends keyof T>(target: T, key: K, value: T[K] | undefined) {
  if (value !== undefined) {
    target[key] = value;
  } else {
    delete target[key];
  }
}

export const manifestSchema = {
  safeParse(input: unknown): SafeParseResult<ParsedManifest> {
    if (!isRecord(input)) return { success: false, error: "Manifest must be an object" };

    const name = parseNonEmptyString(input.name);
    if (!name) return { success: false, error: "Missing or empty manifest name" };

    const description = parseNonEmptyString(input.description);
    if (!description) return { success: false, error: "Missing or empty manifest description" };

    const main = input.main === undefined ? undefined : parseNonEmptyString(input.main);
    if (input.main !== undefined && !main) return { success: false, error: "Invalid manifest main" };

    const usercss = input.usercss === undefined ? undefined : parseNonEmptyString(input.usercss);
    if (input.usercss !== undefined && !usercss) return { success: false, error: "Invalid manifest usercss" };

    const branch = input.branch === undefined ? undefined : parseNonEmptyString(input.branch);
    if (input.branch !== undefined && !branch) return { success: false, error: "Invalid manifest branch" };

    const preview = parseNullableString(input.preview);
    if (!preview.ok) return { success: false, error: "Invalid manifest preview" };

    const readme = parseNullableString(input.readme);
    if (!readme.ok) return { success: false, error: "Invalid manifest readme" };

    if (input.schemes !== undefined && typeof input.schemes !== "string") {
      return { success: false, error: "Invalid manifest schemes" };
    }

    const data: ParsedManifest = {
      ...input,
      name,
      description,
      authors: parseAuthors(input.authors) ?? [],
      preview: preview.value,
      readme: readme.value,
      tags: parseTags(input.tags) ?? []
    };
    setOptional(data, "main", main);
    setOptional(data, "usercss", usercss);
    setOptional(data, "branch", branch);
    setOptional(data, "schemes", input.schemes);
    setOptional(data, "include", parseStringArray(input.include));

    return { success: true, data };
  }
};

export const storedCardItemSchema = {
  safeParse(input: unknown): SafeParseResult<ParsedStoredCardItem> {
    if (!isRecord(input)) return { success: false, error: "Stored item must be an object" };
    if (typeof input.title !== "string") return { success: false, error: "Stored item title must be a string" };

    const data: ParsedStoredCardItem = {
      ...input,
      title: input.title
    };
    setOptional(data, "user", typeof input.user === "string" ? input.user : undefined);
    setOptional(data, "authors", parseAuthors(input.authors));
    setOptional(data, "tags", parseTags(input.tags));

    return { success: true, data };
  }
};
