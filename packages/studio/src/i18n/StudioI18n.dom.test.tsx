// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageSelector } from "../components/LanguageSelector";
import { StudioI18nProvider, useStudioI18n } from "./StudioI18n";
import { StandaloneStudioI18n } from "./StandaloneStudioI18n";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  localStorage.clear();
  document.documentElement.lang = "host";
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  localStorage.clear();
  document.documentElement.removeAttribute("lang");
});

function Probe({ id = "probe" }: { id?: string }) {
  const { locale, setLocale, t } = useStudioI18n();
  return (
    <section data-testid={id} lang={locale}>
      <p>{t("header.inspector")}</p>
      <button onClick={() => setLocale("ja")}>Japanese</button>
      <button onClick={() => setLocale("de")}>German</button>
      <LanguageSelector />
    </section>
  );
}

function click(label: string, scope: HTMLElement = host) {
  const button = [...scope.querySelectorAll("button")].find((item) => item.textContent === label);
  if (!button) throw new Error(`Missing button ${label}`);
  act(() => button.click());
}

it("defaults directly imported components to English", () => {
  act(() => root.render(<Probe />));
  expect(host.querySelector("p")?.textContent).toBe("Inspector");
  expect(host.querySelector('[role="combobox"]')).toBeNull();
});

it("supports independent embedded providers and an uncontrolled choice", () => {
  const getItem = vi.spyOn(Storage.prototype, "getItem");
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  act(() =>
    root.render(
      <>
        <StudioI18nProvider defaultLocale="fr" showLanguageSelector>
          <Probe id="first" />
        </StudioI18nProvider>
        <StudioI18nProvider defaultLocale="es">
          <Probe id="second" />
        </StudioI18nProvider>
      </>,
    ),
  );
  const first = host.querySelector<HTMLElement>('[data-testid="first"]');
  const second = host.querySelector<HTMLElement>('[data-testid="second"]');
  if (!first || !second) throw new Error("Missing embedded providers");
  expect(first.lang).toBe("fr");
  expect(first.querySelector('[role="combobox"]')?.textContent).toContain("Français");
  click("Japanese", first);
  expect(first.lang).toBe("ja");
  expect(first.querySelector("p")?.textContent).toBe("インスペクター");
  expect(second.lang).toBe("es");
  expect(document.documentElement.lang).toBe("host");
  expect(getItem).not.toHaveBeenCalled();
  expect(setItem).not.toHaveBeenCalled();
});

it("leaves controlled updates to the host and suppresses unchanged notifications", () => {
  const onLocaleChange = vi.fn();
  const render = (locale: "ja" | "de") =>
    act(() =>
      root.render(
        <StudioI18nProvider locale={locale} onLocaleChange={onLocaleChange}>
          <Probe />
        </StudioI18nProvider>,
      ),
    );
  render("ja");
  click("Japanese");
  expect(onLocaleChange).not.toHaveBeenCalled();
  click("German");
  expect(onLocaleChange).toHaveBeenCalledWith("de");
  expect(host.querySelector("section")?.lang).toBe("ja");
  render("de");
  expect(host.querySelector("section")?.lang).toBe("de");
});

it("detects the browser language, saves a choice, and restores the standalone document language", () => {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["zh-HK", "en"]);
  act(() =>
    root.render(
      <StandaloneStudioI18n>
        <Probe />
      </StandaloneStudioI18n>,
    ),
  );
  expect(document.documentElement.lang).toBe("zh-TW");
  expect(host.querySelector('[role="combobox"]')?.textContent).toContain("繁體中文");
  click("Japanese");
  expect(document.documentElement.lang).toBe("ja");
  expect(localStorage.getItem("hf-studio-locale")).toBe("ja");
  act(() => root.render(null));
  expect(document.documentElement.lang).toBe("host");
  act(() =>
    root.render(
      <StandaloneStudioI18n>
        <Probe />
      </StandaloneStudioI18n>,
    ),
  );
  expect(document.documentElement.lang).toBe("ja");
});

it("allows standalone language changes when the localStorage getter throws", () => {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["ko-KR"]);
  vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
    throw new Error("Storage blocked");
  });
  act(() =>
    root.render(
      <StandaloneStudioI18n>
        <Probe />
      </StandaloneStudioI18n>,
    ),
  );
  expect(document.documentElement.lang).toBe("ko");
  click("Japanese");
  expect(document.documentElement.lang).toBe("ja");
});
