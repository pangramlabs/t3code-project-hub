import { createFileRoute } from "@tanstack/react-router";
import { StandupRoom } from "../components/projectHub/voice/StandupRoom";
export const Route = createFileRoute("/_chat/standup")({ component: StandupRoom });
