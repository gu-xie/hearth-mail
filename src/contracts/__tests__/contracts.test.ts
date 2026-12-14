import { describe, expect, it } from "vitest";
import {
  ALLOWED_OP_KINDS,
  HEARTH_COMMANDS,
  HEARTH_EVENTS,
  hearthApi,
  type AppConfig,
  type DecisionRequest,
  type DecisionResponse,
} from "../index";

describe("Hearth Mail Phase 0 contracts", () => {
  it("never permits email sending in op_queue OpKind", () => {
    expect(ALLOWED_OP_KINDS).not.toContain("send");
    expect(ALLOWED_OP_KINDS).toContain("archive");
    expect(ALLOWED_OP_KINDS).toContain("move_category");
  });

  it("rejects sendMessage unless user_confirmed_send is explicitly true", async () => {
    await expect(
      hearthApi.sendMessage({
        account_id: "acc-1",
        to: [{ email: "recipient@example.com" }],
        cc: [],
        bcc: [],
        subject: "Test",
        body_text: "Hello",
        user_confirmed_send: false as unknown as true,
      }),
    ).rejects.toThrow("user_confirmed_send");
  });

  it("defines unique Tauri command names and hearth:// event names", () => {
    const commandValues = Object.values(HEARTH_COMMANDS);
    expect(new Set(commandValues).size).toBe(commandValues.length);
    expect(commandValues).toHaveLength(30);

    const eventValues = Object.values(HEARTH_EVENTS);
    expect(new Set(eventValues).size).toBe(eventValues.length);
    for (const ev of eventValues) {
      expect(ev.startsWith("hearth://")).toBe(true);
    }
  });

  it("exposes the built-in updater commands and update-status event", () => {
    expect(HEARTH_COMMANDS.CHECK_FOR_UPDATE).toBe("check_for_update");
    expect(HEARTH_COMMANDS.GET_UPDATE_STATUS).toBe("get_update_status");
    expect(HEARTH_COMMANDS.INSTALL_UPDATE).toBe("install_update");
    expect(HEARTH_EVENTS.UPDATE_STATUS).toBe("hearth://update-status");
  });

  it("models Jev-compatible DecisionRequest/DecisionResponse and AppConfig 1:1", () => {
    const req: DecisionRequest = {
      request_id: "req-1",
      task: "choice",
      question: "Which category?",
      input_text: "Invoice attached",
      labels: ["important", "receipts"],
    };
    const resp: DecisionResponse = {
      request_id: req.request_id,
      provider_id: "strix",
      model: "clef-flash",
      label: "receipts",
      confidence: 0.91,
      scores: [
        { label: "receipts", probability: 0.91 },
        { label: "important", probability: 0.09 },
      ],
      latency_ms: 14,
      leaves_device: true,
    };
    expect(resp.label).toBe("receipts");

    const cfg: AppConfig = {
      classifier: {
        active: "strix",
        fallback: ["jev"],
        timeout_ms: 1500,
        min_confidence: 0.6,
        ask_before_cloud_fallback: true,
        profiles: {
          strix: {
            kind: "jev_compatible",
            base_url: "http://10.110.30.99:8081",
            model: "clef-flash",
          },
          jev: {
            kind: "jev",
            model: "jev-1.14",
            keychain_item: "hearth.jev",
          },
        },
      },
      drafting: {
        active: "off",
        fallback: [],
        timeout_ms: 8000,
        ask_before_cloud_fallback: true,
        profiles: {
          off: { kind: "off" },
        },
      },
      notifications: {
        enabled: true,
        accounts: [],
        categories: ["important", "needs-reply"],
        quiet_hours: { enabled: false, start: "22:00", end: "08:00" },
      },
      layout: {
        split_inbox: true,
        shortcut_map: "hearth",
        density: "comfortable",
        theme: "system",
      },
      privacy: {
        local_only_mode: false,
        ask_before_cloud_fallback: true,
      },
      updates: {
        auto_check: true,
      },
      onboarding: {
        completed: false,
      },
    };
    expect(cfg.updates.auto_check).toBe(true);
    expect(cfg.classifier.profiles.jev.keychain_item).toBe("hearth.jev");
  });
});
