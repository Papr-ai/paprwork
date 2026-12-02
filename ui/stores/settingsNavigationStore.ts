import { create } from "zustand";
import type { SettingsTab } from "../types/settings";

interface SettingsNavigationState {
  token: number;
  pendingTab: SettingsTab | null;
  pendingPlanFocus: boolean;
  /** Section to scroll to once the tab is shown (e.g. "picker-models"). */
  pendingSection: string | null;
  /** Active settings sub-tab while SettingsView is mounted. */
  currentTab: SettingsTab | null;
  navigate: (options: {
    tab?: SettingsTab;
    focusPlan?: boolean;
    section?: string;
  }) => void;
  acknowledgeSection: () => void;
  acknowledgeTab: () => void;
  acknowledgePlanFocus: () => void;
  setCurrentTab: (tab: SettingsTab | null) => void;
}

export const useSettingsNavigationStore = create<SettingsNavigationState>(
  (set) => ({
    token: 0,
    pendingTab: null,
    pendingPlanFocus: false,
    pendingSection: null,
    currentTab: null,
    navigate: (options) =>
      set((state) => ({
        token: state.token + 1,
        pendingTab: options.tab ?? state.pendingTab,
        pendingPlanFocus: options.focusPlan ?? state.pendingPlanFocus,
        pendingSection: options.section ?? state.pendingSection,
      })),
    acknowledgeSection: () => set({ pendingSection: null }),
    acknowledgeTab: () => set({ pendingTab: null }),
    acknowledgePlanFocus: () => set({ pendingPlanFocus: false }),
    setCurrentTab: (tab) => set({ currentTab: tab }),
  }),
);
