import { readFile, writeFile } from "node:fs/promises";
import { ATS, type Ats, type Board } from "./types";

export type RegistryCompany = {
  name: string;
  normalized: string;
  ats: Ats;
  slug: string;
  domain: string | null;
  source: "yc-oss" | "known" | "tracker" | "list";
  tier: number;
};

export type RegistryFile = { generatedAt: string; companies: RegistryCompany[] };

export function isAts(value: string): value is Ats {
  return (ATS as readonly string[]).includes(value);
}

export async function readRegistry(path: string): Promise<RegistryFile> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as RegistryFile;
  if (!parsed || !Array.isArray(parsed.companies)) throw new Error("Registry file is missing companies.");
  return parsed;
}

export async function writeRegistry(path: string, companies: RegistryCompany[]): Promise<void> {
  const body: RegistryFile = { generatedAt: new Date().toISOString(), companies };
  await writeFile(path, `${JSON.stringify(body, null, 2)}\n`);
}

export function toBoards(file: RegistryFile): Board[] {
  return file.companies.filter((company) => isAts(company.ats)).map((company) => ({
    name: company.name,
    ats: company.ats,
    slug: company.slug,
    domain: company.domain,
    source: company.source,
    tier: company.tier,
  }));
}
