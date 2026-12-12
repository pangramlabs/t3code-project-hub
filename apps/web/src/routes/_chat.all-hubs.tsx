import { createFileRoute } from "@tanstack/react-router";
import { AllHubsPage } from "../components/projectHub/AllHubsPage";

export const Route = createFileRoute("/_chat/all-hubs")({ component: AllHubsPage });
