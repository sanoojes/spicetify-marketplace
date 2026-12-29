import * as v from "valibot";

const nonEmptyTrimmedString = v.pipe(v.string(), v.trim(), v.minLength(1));

const optionalFallback = <T extends v.GenericSchema>(schema: T) =>
  v.optional(v.fallback(v.optional(schema), undefined));

const authorSchema = v.fallback(
  v.nullable(
    v.pipe(
      v.object({
        name: nonEmptyTrimmedString,
        url: optionalFallback(v.pipe(v.string(), v.url()))
      }),
      v.transform(({ name, url }) => ({
        name,
        url: url || `https://github.com/${name}`
      }))
    )
  ),
  null
);

const authorsSchema = v.pipe(
  v.array(authorSchema),
  v.transform((authors) => authors.filter((author): author is { name: string; url: string } => author !== null))
);

const tagsSchema = v.union([
  v.array(v.string()),
  v.pipe(
    v.string(),
    v.transform((tag) => [tag])
  )
]);

const nullableStringToEmpty = v.nullish(
  v.pipe(
    v.nullable(v.string()),
    v.transform((value) => value || "")
  ),
  ""
);

export const manifestSchema = v.looseObject({
  name: nonEmptyTrimmedString,
  description: nonEmptyTrimmedString,
  main: v.optional(nonEmptyTrimmedString),
  usercss: v.optional(nonEmptyTrimmedString),
  authors: v.fallback(authorsSchema, []),
  preview: nullableStringToEmpty,
  readme: nullableStringToEmpty,
  tags: v.fallback(tagsSchema, []),
  branch: v.optional(nonEmptyTrimmedString),
  schemes: v.optional(v.string()),
  include: optionalFallback(v.array(v.string()))
});

export const storedCardItemSchema = v.looseObject({
  title: v.string(),
  user: optionalFallback(v.string()),
  authors: optionalFallback(authorsSchema),
  tags: optionalFallback(tagsSchema)
});
