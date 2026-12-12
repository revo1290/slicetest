import { gradleShared } from "./project.js";

const BOOT = "org.springframework.boot";
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const quoted = (id: string) => new RegExp(`["'\`]${escaped(id)}["'\`]`);

/** A line with `apply false` doesn't count: it only makes the plugin available to the modules. */
export async function springBootModules(appRoot: string, buildFile: string, subprojects: { path: string; text: string }[]) {
  const shared = await gradleShared(appRoot);
  const ids = new Map<string, string | undefined>([[BOOT, undefined]]);
  const applies = (text: string, id: string) => text.split("\n").some((line) => quoted(id).test(line) && !/\bapply\s+false\b/.test(line));
  // A convention plugin may apply another one, so go on until nothing new turns up.
  for (let grew = true; grew; ) {
    grew = false;
    for (const plugin of shared.plugins) {
      if (ids.has(plugin.id) || ![...ids.keys()].some((id) => applies(plugin.text, id))) continue;
      ids.set(plugin.id, `${plugin.from}'s ${plugin.id}`);
      grew = true;
    }
  }
  const accessors = shared.aliases.filter((a) => a.id === BOOT).map((a) => `libs.plugins.${a.key.replace(/[-_.]/g, ".")}`);
  const applying = (text: string) => {
    const id = [...ids.keys()].find((i) => applies(text, i));
    if (id) return { via: ids.get(id) };
    const alias = accessors.find((a) => text.split("\n").some((line) => new RegExp(`${escaped(a)}(?![\\w.])`).test(line) && !/\bapply\s+false\b/.test(line)));
    return alias ? { via: undefined } : undefined;
  };
  const modules: { path: string; via: string | undefined }[] = [];
  for (const s of subprojects) {
    if (s.path.split("/").some((part) => ["build-logic", "buildSrc"].includes(part))) continue;
    const found = applying(s.text);
    if (found) modules.push({ path: s.path, via: found.via });
  }
  return { modules, rootApplies: !!applying(buildFile), shared };
}
