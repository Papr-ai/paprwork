/**
 * Settings — which model a new chat opens on.
 *
 * "Last model used" (the default) keeps today's behaviour: a new chat starts on
 * whatever was picked most recently. Choosing a model, or Auto, pins it, so
 * switching models inside one chat no longer moves where the next chat starts.
 */

import React, { useEffect, useState } from "react";
import { gateway } from "../../src/lib/gateway";
import { useModelPickerSettings } from "../../hooks/useModelPickerSettings";
import { useAuthStatus } from "../../hooks/useAuthStatus";
import {
  readPinnedDefaultModel,
  writePinnedDefaultModel,
} from "../../utils/chatModelMemory";
import "./ModelPickerSettings.css";

const LAST_USED = "";

export function DefaultChatModelSetting(): React.ReactElement {
  const { pickerModels, loaded } = useModelPickerSettings();
  const { isModelAvailable } = useAuthStatus();
  const [value, setValue] = useState<string>(
    () => readPinnedDefaultModel() ?? LAST_USED,
  );
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void gateway
      .send("settings:get")
      .then((response) => {
        if (cancelled || !response.success) return;
        const prefs = (
          response.data as {
            uiPreferences?: { defaultChatModelId?: string | null };
          }
        )?.uiPreferences;
        const pinned = prefs?.defaultChatModelId ?? null;
        writePinnedDefaultModel(pinned);
        setValue(pinned ?? LAST_USED);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const options = pickerModels.filter(
    (model) => model.id === value || isModelAvailable(model),
  );

  const choose = async (next: string): Promise<void> => {
    setValue(next);
    const pinned = next === LAST_USED ? null : next;
    writePinnedDefaultModel(pinned);
    try {
      await gateway.send("settings:save-ui-preferences", {
        defaultChatModelId: pinned,
      });
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2000);
    } catch {
      /* the local value still applies on this device */
    }
  };

  return (
    <div className="default-chat-model">
      <label
        className="default-chat-model__label"
        htmlFor="default-chat-model-select"
      >
        Default for new chats
        {saved && (
          <span className="model-picker-settings-card__status model-picker-settings-card__status--saved">
            Saved
          </span>
        )}
      </label>
      <select
        id="default-chat-model-select"
        className="default-chat-model__select"
        value={value}
        disabled={!loaded}
        onChange={(event) => void choose(event.target.value)}
      >
        <option value={LAST_USED}>Last model used</option>
        {options.map((model) => (
          <option key={model.id} value={model.id}>
            {model.name}
          </option>
        ))}
      </select>
    </div>
  );
}
