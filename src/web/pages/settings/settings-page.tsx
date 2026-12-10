import type { ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, NavLink, useParams } from "react-router";
import { useApi } from "../../api/context.tsx";
import { useDesktop } from "../../desktop/use-desktop.ts";
import { PageHeader } from "../../ui/feedback.tsx";
import { BackupSection } from "./backup-section.tsx";
import { CredentialsSection } from "./credentials-section.tsx";
import { ModelsSection } from "./models-section.tsx";
import { NetworkSection } from "./network-section.tsx";
import { OtherModelsSection } from "./other-models-section.tsx";
import { PlatformAccountsSection } from "./platform-accounts-section.tsx";
import { ShortcutsSection } from "./shortcuts-section.tsx";
import { StorageSection } from "./storage-section.tsx";
import { TemplatesSection } from "./templates-section.tsx";
import { TerminologySection } from "./terminology-section.tsx";
import { TranscriptionSection } from "./transcription-section.tsx";
import { WebSearchSection } from "./web-search-section.tsx";

/**
 * Feature settings sections, in the order the settings page lists them. Appearance and the
 * password live in the account menu. 「凭据重置」 needs the desktop shell in local mode (it
 * replaces the master key there), so a local instance outside the client leaves it out;
 * 「出网白名单」 comes last and exists in server mode only, since only a server blocks
 * private addresses.
 */
export const SETTINGS_SECTIONS = ["models", "transcription", "other-models", "web-search", "platform-accounts", "credentials", "templates", "terminology", "storage", "backup", "shortcuts", "network"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** Sections local mode lists only inside the desktop client; server mode always lists them. */
const DESKTOP_SECTIONS: ReadonlySet<SettingsSection> = new Set(["credentials"]);
/** Sections that exist in server mode only. */
const SERVER_SECTIONS: ReadonlySet<SettingsSection> = new Set(["network"]);
const SECTION_VIEWS: Record<SettingsSection, ComponentType> = {
  models: ModelsSection,
  transcription: TranscriptionSection,
  "other-models": OtherModelsSection,
  "web-search": WebSearchSection,
  "platform-accounts": PlatformAccountsSection,
  credentials: CredentialsSection,
  templates: TemplatesSection,
  terminology: TerminologySection,
  storage: StorageSection,
  backup: BackupSection,
  shortcuts: ShortcutsSection,
  network: NetworkSection,
};

function isSettingsSection(section: string | undefined): section is SettingsSection {
  return (SETTINGS_SECTIONS as readonly string[]).includes(section ?? "");
}

/** `/settings/:section`: left section nav and the chosen section; unknown sections go to models. */
export function SettingsPage() {
  const { t } = useTranslation();
  const { section } = useParams();
  const desktop = useDesktop();
  // Local mode keeps a desktop section's route while the shell check settles.
  const server = useApi().mode === "server";
  if (!isSettingsSection(section) || (!server && SERVER_SECTIONS.has(section))) {
    return <Navigate to="/settings/models" replace />;
  }
  const current = section;
  const listed = (item: SettingsSection): boolean => (server ? true : !SERVER_SECTIONS.has(item) && (desktop || !DESKTOP_SECTIONS.has(item)));
  const View = SECTION_VIEWS[current];
  return (
    <div className="@container flex h-full flex-col">
      <PageHeader title={t("settings.title")} />
      <div className="flex min-h-0 flex-1 flex-col @3xl:flex-row">
        <nav className="flex shrink-0 gap-1 overflow-x-auto border-b border-line p-2 @3xl:w-48 @3xl:flex-col @3xl:border-r @3xl:border-b-0" aria-label={t("settings.title")}>
          {SETTINGS_SECTIONS.filter(listed).map((item) => (
            <NavLink
              key={item}
              to={`/settings/${item}`}
              className={({ isActive }) =>
                `rounded-md px-3 py-1.5 text-sm whitespace-nowrap ${isActive ? "bg-accent-soft font-medium text-accent" : "hover:bg-sunken"}`
              }
            >
              {t(`settings.section.${item}`)}
            </NavLink>
          ))}
        </nav>
        <div className="min-w-0 flex-1 overflow-auto p-6">
          <div className="mx-auto max-w-3xl" data-settings-section={current}>
            <h2 className="mb-4 text-base font-semibold">{t(`settings.section.${current}`)}</h2>
            <View />
          </div>
        </div>
      </div>
    </div>
  );
}
