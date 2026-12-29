// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/ai-gateway", name: "createAIGateway", methods: ["run"] },
];
function inspect(input, { absent, unknown }) {
  function gateway(r, c) {
    if (c.method) {
      const expiry = r.get("expiresAt");
      if (expiry === unknown) r.pending.add("expiresAt");
      else if (
        typeof expiry !== "number" ||
        !Number.isSafeInteger(expiry) ||
        expiry <= Date.now() + 60_000
      )
        r.errors.add("Grant must remain valid for more than 60 seconds");
      return;
    }
    for (const key of [
      "price.version",
      "price.approvedBy",
      "price.termsId",
      "price.organization",
      "price.project",
    ])
      stringField(r, r.get(key), key, /^[a-zA-Z0-9_.:-]{1,128}$/);
    stringField(r, r.get("apiKey"), "provider key format", /^[!-~]{1,512}$/);
  }
  function stringField(r, v, key, pattern) {
    if (v === unknown) r.pending.add(key);
    else if (
      typeof v !== "string" ||
      !v.trim() ||
      (pattern && !pattern.test(v))
    )
      r.errors.add("Invalid " + key);
  }
  gateway(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "ai-gateway diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
