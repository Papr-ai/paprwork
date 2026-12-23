// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { ModelSettingsButton } from "../../components/Chat/ModelSettingsButton";

vi.mock("../../components/Chat/ModelSettingsPopover", () => ({ ModelSettingsPopover: () => null }));

const base = {
  model: { id: "auto", name: "Auto", provider: "anthropic" } as never,
  resolved: {} as never,
  onChangeSettings: () => {},
  pickerModels: [],
  hasModel: () => true,
  hostTotalRamGb: null,
  onSelectModel: () => {},
  onOpenSettings: () => {},
  onOpenSettingsModels: () => {},
  open: false,
  onOpenChange: () => {},
  onDismissed: () => {},
};

describe("model pill: who pays", () => {
  it("subscription shows the provider mark", () => {
    const { container } = render(<ModelSettingsButton {...base} payer="anthropic" />);
    expect(container.querySelector(".chat-payer-mark")).not.toBeNull();
    expect(container.querySelector(".papr-logo-mark")).toBeNull();
  });

  it("switched to Papr credits after a limit shows the Papr mark instead", () => {
    const { container } = render(<ModelSettingsButton {...base} payer="credits" switchedToCredits />);
    expect(container.querySelector(".papr-logo-mark")).not.toBeNull();
    expect(container.querySelector(".chat-payer-mark")).toBeNull();
    expect(container.querySelector('[aria-label="Runs on Papr credits"]')).not.toBeNull();
  });
});
