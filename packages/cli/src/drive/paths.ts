import { join } from "node:path";
import { configDir } from "../auth/paths.js";

export const driveStateDir = (): string => join(configDir(), "drive");
