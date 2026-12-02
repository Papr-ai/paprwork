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
    <div className="settings-section" id="default-chat-model">
      <div className="model-picker-settings-card">
        <div className="model-picker-settings-card__header">
          <div>
            <h3 className="model-picker-settings-card__title">
              Default model for new chats
            </h3>
            <p className="model-picker-settings-card__description">
              Pick a model if you'd rather not start on Auto. You can still
              switch models inside any chat.
            </p>
          </div>
          {saved && (
            <span className="model-picker-settings-card__status model-picker-settings-card__status--saved">
              Saved
            </span>
          )}
        </div>
        <select
          className="default-chat-model__select"
          aria-label="Default model for new chats"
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
    </div>
  );
}
