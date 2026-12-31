export interface BuildInfo { commit: string | null; version: string | null }
export function parseBuildInfo(text: string): BuildInfo;
export function readBuildInfo(): BuildInfo;
