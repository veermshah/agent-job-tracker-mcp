type Meta = Record<string, string | number | boolean | null | undefined>;

const SENSITIVE = /token|secret|email|name|subject|from|company|title|body|snippet|text|address|code/i;

function clean(meta?: Meta): Meta {
  const out: Meta = {};
  for (const [k, v] of Object.entries(meta ?? {})) if (!SENSITIVE.test(k)) out[k] = v;
  return out;
}

/** Structured logger that drops any meta key that could carry personal data or secrets. */
export const log = {
  info(event: string, meta?: Meta) {
    console.log(JSON.stringify({ level: "info", event, ...clean(meta) }));
  },
  error(event: string, meta?: Meta) {
    console.error(JSON.stringify({ level: "error", event, ...clean(meta) }));
  },
};
