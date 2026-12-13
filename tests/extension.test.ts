/**
 * Provider registration contract: the shape OMP needs for `/login zcode`,
 * `/model zcode/<model>`, and `/usage`.
 */
import { describe, expect, it } from "bun:test";
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { createExtension, storedEmailLookup, ZCODE_API_ID, ZCODE_PROVIDER_ID } from "../src/zcode-extension.js";
import { FALLBACK_MODELS } from "../src/models.js";
import { zcodeUsageProvider } from "../src/usage.js";
import { asFetch } from "./fetch-stub.js";

/** Unsigned JWT carrying the `user_id` the provider keys accounts on. */
const PLAN_JWT = (() => {
  const head = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({ user_id: "u-stream", iat: 1 })).toString("base64url");
  return `${head}.${body}.c2ln`;
})();

interface Registration {
  name: string;
  config: ProviderConfig;
}

function fakePi(): { registrations: Registration[]; pi: ExtensionAPI } {
  const registrations: Registration[] = [];
  const pi = {
    registerProvider(name: string, config: ProviderConfig) {
      registrations.push({ name, config });
    },
    registerCommand() {},
    appendEntry() {},
    on() {},
  } as unknown as ExtensionAPI;
  return { registrations, pi };
}

const oauthStub: NonNullable<ProviderConfig["oauth"]> = {
  name: "ZCode (Start Plan)",
  async login() {
    return "jwt";
  },
};

async function register(
  models: readonly ProviderModelConfig[] = FALLBACK_MODELS,
): Promise<Registration> {
  const { registrations, pi } = fakePi();
  await createExtension({ loadModels: () => models, discoverModels: async () => models, createOAuth: () => oauthStub })(pi);
  expect(registrations).toHaveLength(1);
  return registrations[0];
}

describe("registration", () => {
  it("registers under the provider id `zcode`", async () => {
    expect((await register()).name).toBe(ZCODE_PROVIDER_ID);
    expect(ZCODE_PROVIDER_ID).toBe("zcode");
  });

  it("points at the Start Plan Anthropic gateway", async () => {
    expect((await register()).config.baseUrl).toBe("https://zcode.z.ai/api/v1/zcode-plan/anthropic");
  });

  it("declares a custom api backed by its own streamSimple", async () => {
    const { config } = await register();
    expect(config.api).toBe(ZCODE_API_ID);
    expect(typeof config.streamSimple).toBe("function");
  });

  it("exposes the discovered catalog and a dynamic refresher", async () => {
    const { config } = await register();
    expect(FALLBACK_MODELS).toEqual(config.models!);
    expect(typeof config.fetchDynamicModels).toBe("function");
  });

  it("wires OAuth for /login and the usage provider for /usage", async () => {
    const { config } = await register();
    expect(config.oauth).toBe(oauthStub);
    expect(config.usage).toBe(zcodeUsageProvider);
    expect(config.usage!.id).toBe("zcode");
  });

  it("never registers an empty model list", async () => {
    const { config } = await register([]);
    expect(config.models!.length).toBeGreaterThan(0);
    expect(FALLBACK_MODELS).toEqual(config.models!);
  });

  it("sends no static API key: the credential comes from OAuth", async () => {
    const { config } = await register();
    expect(config.apiKey).toBeUndefined();
    expect(config.authHeader).toBeUndefined();
  });
});

describe("streamSimple guard", () => {
  it("refuses to stream without a credential", async () => {
    const { config } = await register();
    const model = { id: "GLM-5.3", api: ZCODE_API_ID } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0];
    const context = { messages: [] } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1];
    expect(() => config.streamSimple!(model, context, {})).toThrow(/\/login zcode/);
  });

  it("refuses a credential that is not a plan JWT", async () => {
    const { config } = await register();
    const model = { id: "GLM-5.3", api: ZCODE_API_ID } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0];
    const context = { messages: [] } as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1];
    expect(() => config.streamSimple!(model, context, { apiKey: "not-a-jwt" })).toThrow(/user_id/);
  });
});

describe("streamSimple transport", () => {
  /**
   * The model OMP hands a custom-api `streamSimple` carries the compat of
   * `zcode-start-plan` — which materializes nothing `streamAnthropic` can read.
   * Spreading it and relabelling `api` left `model.compat` undefined and the
   * transport died on `model.compat.supportsEagerToolInputStreaming`.
   */
  const CUSTOM_API_MODEL = {
    id: "GLM-5.3-Flash",
    name: "GLM-5.3-Flash",
    api: ZCODE_API_ID,
    provider: "zcode",
    baseUrl: "https://zcode.z.ai/api/v1/zcode-plan/anthropic",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
  } as unknown as Parameters<NonNullable<ProviderConfig["streamSimple"]>>[0];

  it("materializes anthropic compat instead of inheriting the custom api's", async () => {
    const { registrations, pi } = fakePi();
    let sent: unknown;
    const fetchImpl = asFetch(async (_input, init) => {
      if (typeof init?.body !== "string") throw new Error("Expected serialized JSON");
      sent = JSON.parse(init.body);
      return new Response('{"type":"error","error":{"message":"stub"}}', {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    });

    await createExtension({
      loadModels: () => FALLBACK_MODELS,
      discoverModels: async () => FALLBACK_MODELS,
      createOAuth: () => oauthStub,
      fetchImpl,
      captcha: {
        async getCaptchaToken() {
          return { verifyParam: "stub-param", region: "sgp" };
        },
        urgentCaptcha() {},
        async startCaptchaPool() {},
        shutdownCaptcha() {},
      },
    })(pi);

    const streamSimple = registrations[0].config.streamSimple!;
    const context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as Parameters<
      NonNullable<ProviderConfig["streamSimple"]>
    >[1];

    // Must not throw synchronously: the crash was a TypeError raised while
    // building the request, before any network call.
    const stream = streamSimple(CUSTOM_API_MODEL, context, { apiKey: PLAN_JWT, reasoning: Effort.High, maxTokens: 4096 });
    expect(stream).toBeDefined();

    // Drain so the transport actually builds and dispatches the request.
    try {
      for await (const _event of stream) {
        // The stub upstream answers 400; only reaching it matters here.
      }
    } catch {
      // An upstream error is expected; a compat TypeError would surface above.
    }
    expect(sent).toMatchObject({
      max_tokens: 20_096,
      thinking: { type: "enabled", budget_tokens: 16_000 },
      output_config: { effort: "high" },
    });
  });
});

describe("installed-credential labelling", () => {
  interface StoredRow {
    id: number;
    provider: string;
    disabledCause: string | null;
    credential: { type: "oauth"; access: string; refresh: string; expires: number; accountId: string; orgId: string; email?: string };
  }

  const row = (accountId: string, email: string | undefined, orgId: string, disabledCause: string | null = null): StoredRow => ({
    id: 1,
    provider: ZCODE_PROVIDER_ID,
    disabledCause,
    credential: { type: "oauth", access: "jwt", refresh: "", expires: 0, accountId, orgId, ...(email ? { email } : {}) },
  });

  const storage = (rows: StoredRow[]): AuthStorage => ({ credentials: { list: () => rows } }) as unknown as AuthStorage;

  it("resolves the email of the stored account with that user id and family", () => {
    const lookup = storedEmailLookup(storage([row("u-live", "a@b.dev", "zai"), row("u-other", "c@d.dev", "zai")]));
    expect(lookup("u-live", "zai")).toBe("a@b.dev");
  });

  it("keeps families apart so the same user id can hold two plans", () => {
    const lookup = storedEmailLookup(storage([row("u-live", "a@b.dev", "bigmodel")]));
    expect(lookup("u-live", "zai")).toBeUndefined();
    expect(lookup("u-live", "bigmodel")).toBe("a@b.dev");
  });

  it("ignores disabled rows and rows without an email", () => {
    expect(storedEmailLookup(storage([row("u-live", "a@b.dev", "zai", "revoked")]))("u-live", "zai")).toBeUndefined();
    expect(storedEmailLookup(storage([row("u-live", undefined, "zai")]))("u-live", "zai")).toBeUndefined();
  });

  it("passes a lookup into the oauth factory so the menu can name the account", () => {
    const { registrations, pi } = fakePi();
    let received: unknown;
    createExtension({
      loadModels: () => FALLBACK_MODELS,
      discoverModels: async () => FALLBACK_MODELS,
      createOAuth: (lookup) => {
        received = lookup;
        return oauthStub;
      },
    })(pi);
    expect(registrations).toHaveLength(1);
    expect(typeof received).toBe("function");
  });
});
