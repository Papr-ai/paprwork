/**
 * Settings › Profile: your name, photo, email and phone, and where you're signed in.
 * Same component on the desktop and on apps.papr.ai (the web adapter answers electronAPI.papr).
 */
import React, { useEffect, useRef, useState } from "react";
import { useProfileStore } from "../../stores/profileStore";
import { gateway } from "../../src/lib/gateway";
import { PaprLoginSection } from "./PaprLoginSection";
import { resizeProfilePhoto } from "../../utils/profilePhoto";
import {
  persistProfileFields,
  resolveDisplayProfileImage,
  syncProfileImageToCloud,
} from "../../utils/profileImageSync";

export function ProfileTab() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [paprProfile, setPaprProfile] = useState<{
    userId: string;
    email: string;
    displayName?: string;
    profileImage?: string;
    authenticatedAt: string;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const profileStore = useProfileStore();

  const applyProfileState = (
    data: {
      profile?: {
        name?: string;
        email?: string;
        imageUrl?: string;
        profileImageSyncPending?: boolean;
      };
    } | undefined,
    paprResponse: {
      success: boolean;
      profile?: {
        userId: string;
        email: string;
        displayName?: string;
        profileImage?: string;
        authenticatedAt: string;
      };
    },
  ) => {
    const localImageUrl = data?.profile?.imageUrl ?? "";
    const profileImageSyncPending =
      data?.profile?.profileImageSyncPending === true;

    if (paprResponse.success && paprResponse.profile) {
      setPaprProfile(paprResponse.profile);

      const resolvedImage = resolveDisplayProfileImage(
        localImageUrl,
        paprResponse.profile.profileImage ?? "",
        profileImageSyncPending,
      );

      if (data?.profile) {
        setName(data.profile.name ?? paprResponse.profile.displayName ?? "");
        setEmail(data.profile.email ?? paprResponse.profile.email ?? "");
      } else {
        setName(paprResponse.profile.displayName ?? "");
        setEmail(paprResponse.profile.email ?? "");
      }
      setImageUrl(resolvedImage);
      // Sidebar avatar reads the store — publish the same resolved photo so both never drift.
      useProfileStore.getState().setProfile({ imageUrl: resolvedImage });
      return;
    }

    if (data?.profile) {
      setName(data.profile.name ?? "");
      setEmail(data.profile.email ?? "");
      setImageUrl(data.profile.imageUrl ?? "");
      useProfileStore.getState().setProfile({ imageUrl: data.profile.imageUrl ?? "" });
    }
  };

  // Single source of truth: if the store's photo changes (sidebar refresh, workspace
  // reload), the Profile tab follows it.
  const storeImageUrl = profileStore.imageUrl;
  useEffect(() => {
    if (loaded) setImageUrl(storeImageUrl);
  }, [storeImageUrl, loaded]);

  // Load profile on mount
  useEffect(() => {
    (async () => {
      try {
        const response = await gateway.send("settings:get");
        const data = response.data as {
          profile?: {
            name?: string;
            email?: string;
            imageUrl?: string;
            profileImageSyncPending?: boolean;
          };
        };

        const paprResponse = await window.electronAPI.papr.getProfile();
        applyProfileState(data, paprResponse);
        setLoaded(true);

        // Refresh from Parse in background — do not block Settings UI on cloud latency.
        const loginStatus = await window.electronAPI.papr.checkLoginStatus();
        if (!loginStatus.success || !loginStatus.isLoggedIn) {
          return;
        }

        void window.electronAPI.papr.refreshProfile().then((refreshResult) => {
          if (!refreshResult.success || !refreshResult.profile) {
            return;
          }
          applyProfileState(data, refreshResult);
        });
      } catch (err) {
        console.error("[ProfileTab] Load error:", err);
        setLoaded(true);
      }
    })();

    // Listen for auth success to reload profile
    const handleAuthSuccess = () => {
      console.log("[ProfileTab] Auth success - reloading profile");
      void (async () => {
        const settingsResponse = await gateway.send("settings:get");
        const settingsData = settingsResponse.data as {
          profile?: {
            name?: string;
            email?: string;
            imageUrl?: string;
            profileImageSyncPending?: boolean;
          };
        };

        const cachedResponse = await window.electronAPI.papr.getProfile();
        if (cachedResponse.success && cachedResponse.profile) {
          applyProfileState(settingsData, cachedResponse);
        }

        void window.electronAPI.papr.refreshProfile().then((refreshResult) => {
          const response =
            refreshResult.success && refreshResult.profile
              ? refreshResult
              : cachedResponse;
          if (response.success && response.profile) {
            applyProfileState(settingsData, response);
            void profileStore.loadProfile({ force: true });
          }
        });
      })();
    };

    const handleLogoutSuccess = () => {
      setPaprProfile(null);
    };

    window.addEventListener("papr-auth-success", handleAuthSuccess);
    window.addEventListener("papr-logout-success", handleLogoutSuccess);
    return () => {
      window.removeEventListener("papr-auth-success", handleAuthSuccess);
      window.removeEventListener("papr-logout-success", handleLogoutSuccess);
    };
  }, []);

  const saveProfileFields = async (fields: {
    name: string;
    email: string;
    imageUrl: string;
  }) => {
    const hasImage = Boolean(fields.imageUrl.trim());
    await persistProfileFields({
      ...fields,
      profileImageSyncPending: hasImage,
    });
    profileStore.setProfile(fields);

    const loginStatus = await window.electronAPI.papr.checkLoginStatus();
    if (!loginStatus.success || !loginStatus.isLoggedIn) {
      return;
    }

    const syncResult = await syncProfileImageToCloud(fields);

    if (!syncResult.success) {
      console.warn("[ProfileTab] Cloud profile sync failed:", syncResult.error);
      await persistProfileFields({
        ...fields,
        profileImageSyncPending: hasImage,
      });
      return;
    }

    if (syncResult.cloudUrl) {
      const cloudUrl = syncResult.cloudUrl;
      await persistProfileFields({
        ...fields,
        imageUrl: cloudUrl,
        profileImageSyncPending: false,
      });
      profileStore.setProfile({ imageUrl: cloudUrl });
      setImageUrl(cloudUrl);
      setPaprProfile((current) =>
        current ? { ...current, profileImage: cloudUrl } : current,
      );
      return;
    }

    await persistProfileFields({
      ...fields,
      profileImageSyncPending: false,
    });
  };

  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith("image/")) return;
    if (file.size > 5 * 1024 * 1024) {
      alert("Image must be under 5MB");
      return;
    }

    setSaving(true);
    try {
      const dataUrl = await resizeProfilePhoto(file);
      setImageUrl(dataUrl);
      await saveProfileFields({ name, email, imageUrl: dataUrl });
    } catch (err) {
      console.error("[ProfileTab] Photo publish error:", err);
      alert("Could not save profile photo. Please try again.");
    } finally {
      setSaving(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleRemovePhoto = async () => {
    setImageUrl("");
    if (fileInputRef.current) fileInputRef.current.value = "";

    setSaving(true);
    try {
      await saveProfileFields({ name, email, imageUrl: "" });
    } catch (err) {
      console.error("[ProfileTab] Photo remove error:", err);
      alert("Could not remove profile photo. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await saveProfileFields({ name, email, imageUrl });
    } catch (err) {
      console.error("[ProfileTab] Save error:", err);
    } finally {
      setSaving(false);
    }
  };

  if (!loaded) {
    return (
      <div className="settings-content">
        <div className="settings-section">Loading profile...</div>
      </div>
    );
  }

  return (
    <div className="settings-content">
      <PaprLoginSection
        onApiKeyReceived={() => undefined}
        profileFields={{
          name,
          email,
          imageUrl,
          saving,
          connectedSince: paprProfile?.authenticatedAt,
          onNameChange: setName,
          onEmailChange: setEmail,
          onPhotoUpload: handlePhotoUpload,
          onRemovePhoto: () => void handleRemovePhoto(),
          onSave: handleSave,
          onSyncFromPapr: paprProfile
            ? () => {
                setName(paprProfile.displayName ?? "");
                setEmail(paprProfile.email ?? "");
                setImageUrl(paprProfile.profileImage ?? "");
              }
            : undefined,
          fileInputRef,
        }}
      />
    </div>
  );
}
