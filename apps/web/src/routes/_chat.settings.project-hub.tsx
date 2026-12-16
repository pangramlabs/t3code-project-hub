import { createFileRoute } from "@tanstack/react-router";

import { ProjectHubPrStacksSettings } from "../components/settings/ProjectHubPrStacksSettings";
import { ProjectHubSlackSettings } from "../components/settings/ProjectHubSlackSettings";
import { SettingsPageContainer } from "../components/settings/settingsLayout";

function SettingsProjectHubRoute() {
  return (
    <SettingsPageContainer>
      <ProjectHubPrStacksSettings />
      <ProjectHubSlackSettings embedded />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/project-hub")({
  component: SettingsProjectHubRoute,
});
