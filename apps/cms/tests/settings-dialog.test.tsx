// @vitest-environment happy-dom
import { createCmsRpcClient, type CmsRpcClient } from "@cms/api-contract/client";
import {
  type CmsSettings,
  DEFAULT_CMS_SETTINGS,
  type SettingsDocument,
} from "@cms/api-contract/schemas";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { SettingsDialog } from "@/components/settings-dialog";
import { cleanups, jsonErr, jsonOk } from "./editor-harness";
import { wait, waitFor } from "./test-utils";

interface RecordedRequest {
  method: string;
  url: URL;
  body?: Record<string, unknown>;
}

interface FakeHandlers {
  get?: () => Promise<Response> | Response;
  put?: (body: Record<string, unknown>) => Promise<Response> | Response;
}

function createSettingsFakeClient(handlers: FakeHandlers) {
  const requests: RecordedRequest[] = [];
  const client: CmsRpcClient = createCmsRpcClient("http://cms.local", {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = init?.method ?? "GET";
      if (url.pathname !== "/api/settings") {
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      }
      if (method === "GET" && handlers.get) {
        requests.push({ method, url });
        return handlers.get();
      }
      if (method === "PUT" && handlers.put) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        requests.push({ method, url, body });
        return handlers.put(body);
      }
      throw new Error(`Unexpected request: ${method} ${url.pathname}`);
    },
  });
  return { client, requests };
}

function makeSettings(overrides: Partial<CmsSettings> = {}): CmsSettings {
  return {
    ...(JSON.parse(JSON.stringify(DEFAULT_CMS_SETTINGS)) as CmsSettings),
    video: {
      format: "mp4",
      videoBitrateKbps: 3000,
      audioBitrateKbps: 64,
      maxEdgePx: 1920,
      maxFps: 30,
    },
    textlint: { rules: { "ja-no-abusage": true } },
    ...overrides,
  };
}

function makeDocument(overrides: Partial<SettingsDocument> = {}): SettingsDocument {
  return {
    revision: "rev-1",
    settings: makeSettings({
      image: { format: "webp", quality: 80, maxLongEdgePx: 2000, allowLargerOutput: true },
    }),
    ...overrides,
  };
}

async function mountDialog(client: CmsRpcClient, onSettingsChange = vi.fn()) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(SettingsDialog, { client, onSettingsChange }));
  });
  cleanups.push(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  return { host, onSettingsChange };
}

function dialogOf(host: HTMLElement): HTMLDialogElement {
  const dialog = host.querySelector<HTMLDialogElement>("dialog");
  if (!dialog) {
    throw new Error("dialog not found");
  }
  return dialog;
}

function buttonByText(scope: HTMLElement, label: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === label,
  );
  if (!found) {
    throw new Error(`no button "${label}"`);
  }
  return found;
}

function fieldByLabel(scope: HTMLElement, labelPart: string): HTMLInputElement {
  const label = [...scope.querySelectorAll("label")].find((item) =>
    item.textContent?.includes(labelPart),
  );
  const control = label?.control as HTMLInputElement | undefined;
  if (!control) {
    throw new Error(`no field "${labelPart}"`);
  }
  return control;
}

async function openDialog(host: HTMLElement) {
  const gear = host.querySelector<HTMLButtonElement>('button[aria-label="設定"]');
  if (!gear) {
    throw new Error("settings button not found");
  }
  await act(async () => {
    gear.click();
  });
}

async function fillField(host: HTMLElement, labelPart: string, value: string) {
  const input = fieldByLabel(dialogOf(host), labelPart);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function textlintField(host: HTMLElement): HTMLTextAreaElement {
  const label = [...dialogOf(host).querySelectorAll("label")].find((item) =>
    item.textContent?.includes("textlintのルール"),
  );
  const control = label?.control as HTMLTextAreaElement | undefined;
  if (!control) {
    throw new Error("no textlint field");
  }
  return control;
}

async function fillTextlint(host: HTMLElement, value: string) {
  const textarea = textlintField(host);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      textarea,
      value,
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function setCheckbox(host: HTMLElement, labelPart: string, checked: boolean) {
  const input = fieldByLabel(dialogOf(host), labelPart);
  if (input.checked === checked) {
    return;
  }
  await act(async () => {
    input.click();
  });
  if (input.checked !== checked) {
    // Some DOM implementations only fire change on the property flip.
    await act(async () => {
      input.checked = checked;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
}

async function clickInDialog(host: HTMLElement, label: string) {
  await act(async () => {
    buttonByText(dialogOf(host), label).click();
    await wait(30);
  });
}

function puts(requests: RecordedRequest[]) {
  return requests.filter((request) => request.method === "PUT");
}

function gets(requests: RecordedRequest[]) {
  return requests.filter((request) => request.method === "GET");
}

describe("settings dialog (ADR-073 PR 2)", () => {
  it("focuses the heading on open, before the loaded settings enable the inputs", async () => {
    // While loading every input is disabled, so showModal() would otherwise
    // focus the first enabled element near the bottom and scroll there.
    let resolveGet: ((response: Response) => void) | undefined;
    const { client } = createSettingsFakeClient({
      get: () =>
        new Promise<Response>((resolve) => {
          resolveGet = resolve;
        }),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);

    const heading = dialogOf(host).querySelector("h2");
    expect(heading?.textContent).toBe("設定");
    expect(document.activeElement).toBe(heading);

    resolveGet?.(jsonOk(makeDocument()));
    await waitFor(() => fieldByLabel(dialogOf(host), "画質").value === "80", "loaded form");
    expect(document.activeElement).toBe(heading);
  });

  it("blocks saving when settings cannot be loaded, then recovers on reload", async () => {
    const document = makeDocument();
    let getCalls = 0;
    const { client, requests } = createSettingsFakeClient({
      get: () => {
        getCalls += 1;
        return getCalls === 1
          ? jsonErr(422, "INVALID_SETTINGS", "settings.json is broken")
          : jsonOk(document);
      },
    });
    const { host, onSettingsChange } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => dialogOf(host).querySelector('[role="alert"]') !== null,
      "load failure alert",
    );

    const dialog = dialogOf(host);
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
      "設定を読み込めませんでした",
    );
    expect(buttonByText(dialog, "保存").disabled).toBe(true);

    await clickInDialog(host, "再試行");
    await waitFor(() => fieldByLabel(dialogOf(host), "画質").value === "80", "reloaded quality");

    expect(gets(requests)).toHaveLength(2);
    expect(buttonByText(dialogOf(host), "保存").disabled).toBe(false);
    expect(dialogOf(host).querySelector('[role="alert"]')).toBeNull();
    expect(onSettingsChange).toHaveBeenCalledWith(document);
  });

  it("saves the edited image settings with the loaded revision, keeping video and textlint", async () => {
    const loaded = makeDocument();
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(loaded),
      put: (body) => jsonOk({ revision: "rev-2", settings: body.settings }),
    });
    const { host, onSettingsChange } = await mountDialog(client);

    await openDialog(host);
    await waitFor(() => fieldByLabel(dialogOf(host), "画質").value === "80", "loaded form");

    await fillField(host, "画質", "90");
    await fillField(host, "長辺の上限", "900");
    await setCheckbox(host, "元より大きくなっても変換後を送る", false);
    await clickInDialog(host, "保存");

    await waitFor(
      () => dialogOf(host).textContent?.includes("保存しました。") ?? false,
      "saved notice",
    );

    expect(puts(requests)).toHaveLength(1);
    const sent = puts(requests)[0]?.body as { revision: string; settings: CmsSettings };
    expect(sent.revision).toBe("rev-1");
    expect(sent.settings.image).toEqual({
      format: "webp",
      quality: 90,
      maxLongEdgePx: 900,
      allowLargerOutput: false,
    });
    expect(sent.settings.video).toEqual(loaded.settings.video);
    expect(sent.settings.textlint).toEqual(loaded.settings.textlint);
    expect(onSettingsChange).toHaveBeenLastCalledWith({
      revision: "rev-2",
      settings: sent.settings,
    });
  });

  it("saves the edited video settings, keeping the loaded image and textlint", async () => {
    const loaded = makeDocument();
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(loaded),
      put: (body) => jsonOk({ revision: "rev-2", settings: body.settings }),
    });
    const { host, onSettingsChange } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => fieldByLabel(dialogOf(host), "映像ビットレート").value === "3000",
      "loaded video form",
    );

    await fillField(host, "映像ビットレート", "4000");
    await fillField(host, "音声ビットレート", "128");
    await fillField(host, "幅・高さの上限", "1280");
    await fillField(host, "最大 fps", "24");
    await clickInDialog(host, "保存");

    await waitFor(
      () => dialogOf(host).textContent?.includes("保存しました。") ?? false,
      "saved notice",
    );

    expect(puts(requests)).toHaveLength(1);
    const sent = puts(requests)[0]?.body as { revision: string; settings: CmsSettings };
    expect(sent.revision).toBe("rev-1");
    expect(sent.settings.video).toEqual({
      format: "mp4",
      videoBitrateKbps: 4000,
      audioBitrateKbps: 128,
      maxEdgePx: 1280,
      maxFps: 24,
    });
    expect(sent.settings.image).toEqual(loaded.settings.image);
    expect(sent.settings.textlint).toEqual(loaded.settings.textlint);
    expect(onSettingsChange).toHaveBeenLastCalledWith({
      revision: "rev-2",
      settings: sent.settings,
    });
  });

  it("does not send out-of-range video values and shows the error by the field", async () => {
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(makeDocument()),
      put: () => expect.unreachable("invalid video settings must not be sent"),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => fieldByLabel(dialogOf(host), "映像ビットレート").value === "3000",
      "loaded video form",
    );

    await fillField(host, "映像ビットレート", "199");
    await clickInDialog(host, "保存");

    const dialog = dialogOf(host);
    expect(dialog.textContent).toContain("映像ビットレートは200〜20000の整数で入力してください。");
    expect(dialog.textContent).not.toContain("保存しました。");
    expect(puts(requests)).toHaveLength(0);
  });

  it("does not send out-of-range values and shows the error by the field", async () => {
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(makeDocument()),
      put: () => expect.unreachable("invalid settings must not be sent"),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(() => fieldByLabel(dialogOf(host), "画質").value === "80", "loaded form");

    await fillField(host, "画質", "0");
    await clickInDialog(host, "保存");

    const dialog = dialogOf(host);
    expect(dialog.textContent).toContain("画質は1〜100の整数で入力してください。");
    expect(dialog.textContent).not.toContain("保存しました。");
    expect(puts(requests)).toHaveLength(0);
  });

  it("resets the form to the defaults without saving", async () => {
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(makeDocument()),
      put: () => expect.unreachable("reset must not save"),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(() => fieldByLabel(dialogOf(host), "画質").value === "80", "loaded form");

    await fillField(host, "画質", "33");
    await fillField(host, "長辺の上限", "500");
    await fillField(host, "映像ビットレート", "9000");
    await fillField(host, "最大 fps", "15");
    await clickInDialog(host, "初期値に戻す（保存が必要です）");

    expect(fieldByLabel(dialogOf(host), "画質").value).toBe("75");
    expect(fieldByLabel(dialogOf(host), "長辺の上限").value).toBe("1200");
    expect(fieldByLabel(dialogOf(host), "元より大きくなっても変換後を送る").checked).toBe(true);
    expect(fieldByLabel(dialogOf(host), "映像ビットレート").value).toBe("2000");
    expect(fieldByLabel(dialogOf(host), "音声ビットレート").value).toBe("32");
    expect(fieldByLabel(dialogOf(host), "幅・高さの上限").value).toBe("1200");
    expect(fieldByLabel(dialogOf(host), "最大 fps").value).toBe("60");
    expect(puts(requests)).toHaveLength(0);
  });

  it("shows each differing image field on conflict, then adopting the latest replaces the form without saving", async () => {
    const loaded = makeDocument({
      settings: makeSettings({
        image: { format: "webp", quality: 75, maxLongEdgePx: 1200, allowLargerOutput: true },
      }),
    });
    const latest: SettingsDocument = {
      revision: "rev-9",
      settings: makeSettings({
        image: { format: "webp", quality: 90, maxLongEdgePx: 1500, allowLargerOutput: true },
        video: {
          format: "mp4",
          videoBitrateKbps: 5000,
          audioBitrateKbps: 64,
          maxEdgePx: 1920,
          maxFps: 30,
        },
      }),
    };
    let putCalls = 0;
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(loaded),
      put: (body) => {
        putCalls += 1;
        return putCalls === 1
          ? jsonErr(409, "REVISION_CONFLICT", "changed elsewhere", { latest })
          : jsonOk({ revision: "rev-10", settings: body.settings });
      },
    });
    const { host, onSettingsChange } = await mountDialog(client);

    await openDialog(host);
    await waitFor(() => fieldByLabel(dialogOf(host), "画質").value === "75", "loaded form");

    await fillField(host, "画質", "80");
    await clickInDialog(host, "保存");
    await waitFor(
      () => dialogOf(host).textContent?.includes("最新の設定を使う") ?? false,
      "conflict choices",
    );

    const dialog = dialogOf(host);
    expect(dialog.textContent).toContain("画質: 最新 90 / 自分 80");
    expect(dialog.textContent).toContain("長辺の上限: 最新 1500 / 自分 1200");
    expect(dialog.textContent).toContain("映像ビットレート: 最新 5000 / 自分 3000");
    // My edit is left untouched while the choice is pending.
    expect(fieldByLabel(dialog, "画質").value).toBe("80");

    await clickInDialog(host, "最新の設定を使う");

    expect(fieldByLabel(dialogOf(host), "画質").value).toBe("90");
    expect(fieldByLabel(dialogOf(host), "長辺の上限").value).toBe("1500");
    expect(fieldByLabel(dialogOf(host), "映像ビットレート").value).toBe("5000");
    expect(dialogOf(host).textContent).not.toContain("ほかの端末で先に設定が変更されました");
    expect(puts(requests)).toHaveLength(1);
    expect(onSettingsChange).toHaveBeenLastCalledWith(latest);

    // The adopted revision is the base of the next save.
    await fillField(host, "画質", "85");
    await clickInDialog(host, "保存");
    await waitFor(
      () => dialogOf(host).textContent?.includes("保存しました。") ?? false,
      "saved after adopting latest",
    );
    const secondPut = puts(requests)[1]?.body as { revision: string; settings: CmsSettings };
    expect(secondPut.revision).toBe("rev-9");
    expect(secondPut.settings.image.quality).toBe(85);
    expect(secondPut.settings.video.videoBitrateKbps).toBe(5000);
  });

  it("overwrites with the latest revision on conflict, and repeats the conflict display if it loses again", async () => {
    const loaded = makeDocument({
      settings: makeSettings({
        image: { format: "webp", quality: 75, maxLongEdgePx: 1200, allowLargerOutput: true },
      }),
    });
    const latest1: SettingsDocument = {
      revision: "rev-9",
      settings: makeSettings({
        image: { format: "webp", quality: 90, maxLongEdgePx: 1200, allowLargerOutput: true },
      }),
    };
    const latest2: SettingsDocument = {
      revision: "rev-11",
      settings: makeSettings({
        image: { format: "webp", quality: 95, maxLongEdgePx: 1200, allowLargerOutput: true },
      }),
    };
    let putCalls = 0;
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(loaded),
      put: (body) => {
        putCalls += 1;
        if (putCalls === 1) {
          return jsonErr(409, "REVISION_CONFLICT", "changed elsewhere", { latest: latest1 });
        }
        if (putCalls === 2) {
          return jsonErr(409, "REVISION_CONFLICT", "changed again", { latest: latest2 });
        }
        return jsonOk({ revision: "rev-12", settings: body.settings });
      },
    });
    const { host, onSettingsChange } = await mountDialog(client);

    await openDialog(host);
    await waitFor(() => fieldByLabel(dialogOf(host), "画質").value === "75", "loaded form");

    await fillField(host, "画質", "80");
    await clickInDialog(host, "保存");
    await waitFor(
      () => dialogOf(host).textContent?.includes("画質: 最新 90 / 自分 80") ?? false,
      "first conflict",
    );

    await clickInDialog(host, "自分の設定で上書きする");
    await waitFor(
      () => dialogOf(host).textContent?.includes("画質: 最新 95 / 自分 80") ?? false,
      "second conflict",
    );
    const overwritePut = puts(requests)[1]?.body as { revision: string } | undefined;
    expect(overwritePut?.revision).toBe("rev-9");

    await clickInDialog(host, "自分の設定で上書きする");
    await waitFor(
      () => dialogOf(host).textContent?.includes("保存しました。") ?? false,
      "saved after overwrite",
    );

    expect(puts(requests)).toHaveLength(3);
    const thirdPut = puts(requests)[2]?.body as { revision: string; settings: CmsSettings };
    expect(thirdPut.revision).toBe("rev-11");
    expect(thirdPut.settings.image.quality).toBe(80);
    expect(onSettingsChange).toHaveBeenLastCalledWith({
      revision: "rev-12",
      settings: thirdPut.settings,
    });
  });

  it("overwrites with my image, video and textlint settings on conflict", async () => {
    const loaded = makeDocument({
      settings: makeSettings({
        image: { format: "webp", quality: 75, maxLongEdgePx: 1200, allowLargerOutput: true },
      }),
    });
    const latest: SettingsDocument = {
      revision: "rev-9",
      settings: makeSettings({
        image: { format: "webp", quality: 90, maxLongEdgePx: 1200, allowLargerOutput: true },
        video: {
          format: "mp4",
          videoBitrateKbps: 5000,
          audioBitrateKbps: 96,
          maxEdgePx: 2560,
          maxFps: 24,
        },
        textlint: { rules: { "ja-no-abusage": false, "preset-ai-words-ja": true } },
      }),
    };
    let putCalls = 0;
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(loaded),
      put: (body) => {
        putCalls += 1;
        return putCalls === 1
          ? jsonErr(409, "REVISION_CONFLICT", "changed elsewhere", { latest })
          : jsonOk({ revision: "rev-10", settings: body.settings });
      },
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(() => fieldByLabel(dialogOf(host), "画質").value === "75", "loaded form");

    await fillField(host, "画質", "80");
    await fillField(host, "映像ビットレート", "4000");
    await fillTextlint(host, '{"preset-ai-words-ja": false}');
    await clickInDialog(host, "保存");
    await waitFor(
      () => dialogOf(host).textContent?.includes("画質: 最新 90 / 自分 80") ?? false,
      "conflict",
    );

    const dialog = dialogOf(host);
    expect(dialog.textContent).toContain("映像ビットレート: 最新 5000 / 自分 4000");
    expect(dialog.textContent).toContain("音声ビットレート: 最新 96 / 自分 64");
    expect(dialog.textContent).toContain("幅・高さの上限: 最新 2560 / 自分 1920");
    expect(dialog.textContent).toContain("最大fps: 最新 24 / 自分 30");
    expect(dialog.textContent).toContain(
      'textlintのルール: 最新 {"ja-no-abusage":false,"preset-ai-words-ja":true} / 自分 {"preset-ai-words-ja":false}',
    );

    await clickInDialog(host, "自分の設定で上書きする");
    await waitFor(
      () => dialogOf(host).textContent?.includes("保存しました。") ?? false,
      "saved after overwrite",
    );

    expect(puts(requests)).toHaveLength(2);
    const overwritePut = puts(requests)[1]?.body as { revision: string; settings: CmsSettings };
    expect(overwritePut.revision).toBe("rev-9");
    expect(overwritePut.settings.image).toEqual({
      format: "webp",
      quality: 80,
      maxLongEdgePx: 1200,
      allowLargerOutput: true,
    });
    // My video and textlint settings layer over the latest.
    expect(overwritePut.settings.video).toEqual({
      ...loaded.settings.video,
      videoBitrateKbps: 4000,
    });
    expect(overwritePut.settings.video).not.toEqual(latest.settings.video);
    expect(overwritePut.settings.textlint).toEqual({
      rules: { "preset-ai-words-ja": false },
    });
    expect(overwritePut.settings.textlint).not.toEqual(latest.settings.textlint);
  });

  it("saves the edited textlint override, keeping the loaded image and video", async () => {
    const loaded = makeDocument();
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(loaded),
      put: (body) => jsonOk({ revision: "rev-2", settings: body.settings }),
    });
    const { host, onSettingsChange } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => textlintField(host).value === '{\n  "ja-no-abusage": true\n}',
      "loaded textlint form",
    );

    const details = [...dialogOf(host).querySelectorAll("details")].find((item) =>
      item.querySelector("summary")?.textContent?.includes("初期設定のルール"),
    );
    expect(details?.querySelector("summary")?.textContent).toContain("初期設定のルール");
    const initialRules = details?.querySelector("textarea");
    expect(initialRules?.readOnly).toBe(true);
    expect(initialRules?.value).toContain('"preset-ja-technical-writing"');
    expect(initialRules?.value).toContain('"max-kanji-continuous-len"');

    await fillTextlint(
      host,
      '{"ja-no-abusage": false, "preset-ja-technical-writing": {"max-kanji-continuous-len": {"max": 10}}}',
    );
    await clickInDialog(host, "保存");

    await waitFor(
      () => dialogOf(host).textContent?.includes("保存しました。") ?? false,
      "saved notice",
    );

    expect(puts(requests)).toHaveLength(1);
    const sent = puts(requests)[0]?.body as { revision: string; settings: CmsSettings };
    expect(sent.revision).toBe("rev-1");
    expect(sent.settings.textlint).toEqual({
      rules: {
        "ja-no-abusage": false,
        "preset-ja-technical-writing": { "max-kanji-continuous-len": { max: 10 } },
      },
    });
    expect(sent.settings.image).toEqual(loaded.settings.image);
    expect(sent.settings.video).toEqual(loaded.settings.video);
    expect(onSettingsChange).toHaveBeenLastCalledWith({
      revision: "rev-2",
      settings: sent.settings,
    });
  });

  it("does not send textlint rules that are not JSON and shows the error by the field", async () => {
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(makeDocument()),
      put: () => expect.unreachable("invalid textlint JSON must not be sent"),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => textlintField(host).value.includes("ja-no-abusage"),
      "loaded textlint form",
    );

    await fillTextlint(host, "{not json");
    await clickInDialog(host, "保存");

    const dialog = dialogOf(host);
    expect(dialog.textContent).toContain("textlintのルールはJSONとして読み取れませんでした。");
    expect(dialog.textContent).not.toContain("保存しました。");
    expect(puts(requests)).toHaveLength(0);
  });

  it("does not send a textlint rule name outside the bundled defaults", async () => {
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(makeDocument()),
      put: () => expect.unreachable("unknown textlint rules must not be sent"),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => textlintField(host).value.includes("ja-no-abusage"),
      "loaded textlint form",
    );

    await fillTextlint(host, '{"unknown-rule": true}');
    await clickInDialog(host, "保存");

    const dialog = dialogOf(host);
    expect(dialog.textContent).toContain("初期設定にないルール・プリセット名です: unknown-rule");
    expect(dialog.textContent).not.toContain("保存しました。");
    expect(puts(requests)).toHaveLength(0);
  });

  it("does not send a textlint rule value that is neither boolean nor object", async () => {
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(makeDocument()),
      put: () => expect.unreachable("wrongly typed textlint rules must not be sent"),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => textlintField(host).value.includes("ja-no-abusage"),
      "loaded textlint form",
    );

    await fillTextlint(host, '{"ja-no-abusage": 42}');
    await clickInDialog(host, "保存");

    const dialog = dialogOf(host);
    expect(dialog.textContent).toContain(
      "textlintのルールは「ルール名: true / false またはオプションのオブジェクト」のJSONで入力してください。",
    );
    expect(dialog.textContent).not.toContain("保存しました。");
    expect(puts(requests)).toHaveLength(0);
  });

  it("shows the textlint difference on conflict", async () => {
    const loaded = makeDocument();
    const latest: SettingsDocument = {
      revision: "rev-9",
      settings: makeSettings({ textlint: { rules: { "ja-no-abusage": false } } }),
    };
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(loaded),
      put: () => jsonErr(409, "REVISION_CONFLICT", "changed elsewhere", { latest }),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => textlintField(host).value.includes("ja-no-abusage"),
      "loaded textlint form",
    );

    await fillTextlint(host, '{"preset-ai-words-ja": false}');
    await clickInDialog(host, "保存");
    await waitFor(
      () => dialogOf(host).textContent?.includes("textlintのルール: 最新") ?? false,
      "textlint conflict diff",
    );

    expect(dialogOf(host).textContent).toContain(
      'textlintのルール: 最新 {"ja-no-abusage":false} / 自分 {"preset-ai-words-ja":false}',
    );
    expect(puts(requests)).toHaveLength(1);
  });

  it("resets the textlint rules to {} without saving", async () => {
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(makeDocument()),
      put: () => expect.unreachable("reset must not save"),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => textlintField(host).value.includes("ja-no-abusage"),
      "loaded textlint form",
    );

    await fillTextlint(host, '{"preset-ai-words-ja": false}');
    await clickInDialog(host, "初期値に戻す（保存が必要です）");

    expect(textlintField(host).value).toBe("{}");
    expect(puts(requests)).toHaveLength(0);
  });

  it("does not send an unknown preset subrule and shows the error by the field", async () => {
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(makeDocument()),
      put: () => expect.unreachable("unknown preset subrules must not be sent"),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => textlintField(host).value.includes("ja-no-abusage"),
      "loaded textlint form",
    );

    await fillTextlint(host, '{"preset-japanese": {"made-up-rule": false}}');
    await clickInDialog(host, "保存");

    const dialog = dialogOf(host);
    expect(dialog.textContent).toContain(
      "プリセット「preset-japanese」にないサブルール名です: made-up-rule",
    );
    expect(dialog.textContent).not.toContain("保存しました。");
    expect(puts(requests)).toHaveLength(0);
  });

  it("does not send an option whose type differs from the initial settings", async () => {
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(makeDocument()),
      put: () => expect.unreachable("mistyped textlint options must not be sent"),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => textlintField(host).value.includes("ja-no-abusage"),
      "loaded textlint form",
    );

    await fillTextlint(
      host,
      '{"preset-ja-technical-writing": {"max-kanji-continuous-len": {"max": "8"}}}',
    );
    await clickInDialog(host, "保存");

    const dialog = dialogOf(host);
    expect(dialog.textContent).toContain("オプション「max」");
    expect(dialog.textContent).toContain("型（number）");
    expect(dialog.textContent).not.toContain("保存しました。");
    expect(puts(requests)).toHaveLength(0);
  });

  it("shows that textlint cannot be compared while its input is invalid on conflict", async () => {
    const loaded = makeDocument();
    const latest: SettingsDocument = {
      revision: "rev-9",
      settings: makeSettings({ textlint: { rules: { "ja-no-abusage": false } } }),
    };
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(loaded),
      put: () => jsonErr(409, "REVISION_CONFLICT", "changed elsewhere", { latest }),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(
      () => textlintField(host).value.includes("ja-no-abusage"),
      "loaded textlint form",
    );

    await fillTextlint(host, '{"preset-ai-words-ja": false}');
    await clickInDialog(host, "保存");
    await waitFor(
      () => dialogOf(host).textContent?.includes("textlintのルール: 最新") ?? false,
      "textlint conflict diff",
    );

    // A mid-edit, unreadable textarea must not fall back to "no differences".
    await fillTextlint(host, "{");
    await waitFor(
      () =>
        dialogOf(host).textContent?.includes("textlintのルール: 入力が不正なため比較できません") ??
        false,
      "incomparable textlint diff",
    );

    expect(dialogOf(host).textContent).not.toContain("設定に違いはありません");
    expect(puts(requests)).toHaveLength(1);
  });

  it("shows each input error by its field and summarises only the count at the foot of the body", async () => {
    const { client, requests } = createSettingsFakeClient({
      get: () => jsonOk(makeDocument()),
      put: () => expect.unreachable("invalid settings must not be sent"),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(() => fieldByLabel(dialogOf(host), "画質").value === "80", "loaded form");

    await fillField(host, "画質", "0");
    await fillField(host, "映像ビットレート", "199");
    await clickInDialog(host, "保存");

    const dialog = dialogOf(host);
    expect(dialog.textContent).toContain("2 件の項目を直してください。");
    expect(dialog.textContent).toContain("画質は1〜100の整数で入力してください。");
    expect(dialog.textContent).toContain("映像ビットレートは200〜20000の整数で入力してください。");
    expect(dialog.textContent).not.toContain("入力エラーが 2 件あります。");
    expect(puts(requests)).toHaveLength(0);
  });

  it("asks before discarding unsaved changes on close, and does not ask after saving", async () => {
    const { client } = createSettingsFakeClient({
      get: () => jsonOk(makeDocument()),
      put: (body) => jsonOk({ revision: "rev-2", settings: body.settings }),
    });
    const { host } = await mountDialog(client);
    await openDialog(host);
    await waitFor(() => fieldByLabel(dialogOf(host), "画質").value === "80", "loaded form");

    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    try {
      await fillField(host, "画質", "90");
      await clickInDialog(host, "閉じる");

      expect(confirm).toHaveBeenCalledTimes(1);
      expect(dialogOf(host).open).toBe(true);

      confirm.mockReturnValue(true);
      await clickInDialog(host, "閉じる");
      expect(dialogOf(host).open).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("moves focus to the conflict box, keeps adopting the latest primary and makes overwriting destructive", async () => {
    const loaded = makeDocument({
      settings: makeSettings({
        image: { format: "webp", quality: 75, maxLongEdgePx: 1200, allowLargerOutput: true },
      }),
    });
    const latest: SettingsDocument = {
      revision: "rev-9",
      settings: makeSettings({
        image: { format: "webp", quality: 90, maxLongEdgePx: 1500, allowLargerOutput: true },
      }),
    };
    const { client } = createSettingsFakeClient({
      get: () => jsonOk(loaded),
      put: () => jsonErr(409, "REVISION_CONFLICT", "changed elsewhere", { latest }),
    });
    const { host } = await mountDialog(client);

    await openDialog(host);
    await waitFor(() => fieldByLabel(dialogOf(host), "画質").value === "75", "loaded form");
    await fillField(host, "画質", "80");
    await clickInDialog(host, "保存");
    await waitFor(
      () => dialogOf(host).textContent?.includes("設定の競合") ?? false,
      "conflict box",
    );

    const dialog = dialogOf(host);
    const conflictBox = [...dialog.querySelectorAll("div")].find(
      (item) => item.getAttribute("role") === "alert" && item.textContent?.includes("設定の競合"),
    );
    expect(document.activeElement).toBe(conflictBox);
    expect(buttonByText(dialog, "最新の設定を使う").className).toContain("bg-primary");
    expect(buttonByText(dialog, "自分の設定で上書きする").className).toContain("bg-destructive");
  });
});
