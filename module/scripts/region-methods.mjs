// sync_regions, which brings the regions the bridge made on one level set of a scene to a given list. planRegionSync
// runs every check and reads only. writeRegionSync writes the plan and reports from the stored data.

import { isPlainObject, sameData, writeOutcome } from "./data-diff.mjs";
import { findDocument, systemTypes, unknownType } from "./document-access.mjs";
import { rulesOf } from "./document-rules.mjs";
import { MethodError } from "./errors.mjs";
import { shapeOnCanvas } from "./region-data.mjs";
import { absoluteSystem, pendingOf, referenceFields, sameReferences } from "./region-references.mjs";
import { FLAG_SCOPE, isManaged, levelCount, ownedEntries, replacedBySync, sameLevelSet, sameLevels } from "./scope.mjs";
import { checkLevels, sceneFrame, sceneRect } from "./world.mjs";
import {
  checkAsked,
  firstRepeat,
  kindOf,
  NOT_CREATED,
  planBuilt,
  planUpdate,
  refuse,
  refuseRuled,
  withoutOwnFlags
} from "./write-checks.mjs";
import { runSteps, updatesOf, writtenBefore, writtenPart, wrote } from "./write-steps.mjs";

/** @typedef {{field: string, region: string}} Pending a region named by a name that no region of the scene has yet */
/**
 * @typedef {object} BehaviorPlan what one behavior of an entry leads to
 * @property {string} id the id the behavior has, or is created under
 * @property {string} name the name it is stored under, which is empty for one without a name
 * @property {string} type
 * @property {any} document the behavior to change, null for one to create
 * @property {Record<string, any> | null} data the data to create it from
 * @property {import("./data-diff.mjs").Asked} write
 * @property {Pending[]} pending
 * @property {() => BehaviorPlan} [afterCreate] applies the results of creating regions to the validated references
 */
/**
 * @typedef {object} RegionPlan what one entry of the request leads to
 * @property {string} id the id the region has, or is created under
 * @property {string} name
 * @property {any} document the region to change, null for one to create
 * @property {Record<string, any> | null} data the data to create it from, without its behaviors
 * @property {import("./data-diff.mjs").Asked} write
 * @property {BehaviorPlan[] | null} behaviors null for an entry that says nothing of behaviors
 * @property {boolean} deferred whether a new region's behaviors must be created after the region batch
 * @property {any[]} stale the bridge-made behaviors of the region that the entry does not name
 */
/**
 * @typedef {object} WaitingPlan a behavior of another region that waited for a region of this call by its name
 * @property {any} region the region the behavior lies in
 * @property {any} document the behavior
 * @property {import("./data-diff.mjs").Asked} write its destinations with the regions found, and the names still open
 * @property {string[]} names the names that lead to a region now
 * @property {Pending[]} pending the names it waited for
 * @property {(Pending & Target)[]} found the names that lead to a region now, each with the region
 */
/** @typedef {{regions: RegionPlan[], deleted: any[], handPlaced: {id: string, name: string}[], waiting: WaitingPlan[]}} Plan */
/** @typedef {{id: string, uuid: string, levels: number, proposed?: string}} Target a region a name leads to, and how many levels it is on */

const PENDING_FLAG = `flags.${FLAG_SCOPE}.pending`;

/** The bridge's own flag of a document it creates. A behavior keeps in it the regions it names that do not exist yet. */
const bridgeFlag = (pending = []) => ({ [FLAG_SCOPE]: { managed: true, ...(pending.length > 0 && { pending }) } });

/** What the bridge's own flag of a behavior that exists is to say of the regions that do not exist yet. */
const withPending = (write, pending) =>
  pending.length > 0
    ? { ...write, wanted: { ...write.wanted, flags: { ...write.wanted.flags, [FLAG_SCOPE]: { pending } } } }
    : { ...write, remove: [...write.remove, PENDING_FLAG] };

/**
 * What the sync finds a bridge-made behavior of a region by, in the words of a refusal: its type and its name. One
 * without a name is stored without one, so that Foundry shows the label of its type
 * (client/documents/region-behavior.mjs:76-78), and goes by its type.
 */
const behaviorKey = (type, name) => `${type} "${name || type}"`;

/**
 * What Foundry does with a behavior of a type and its data model does not say, each as a check that answers with the
 * sentence of a refusal or with nothing. `region` is asked of the number of levels the behavior's region is on, and
 * `target` of each document a reference of the behavior leads to.
 */
const BEHAVIOR_CHECKS = Object.freeze({
  // It offers a token the other levels its region is on (client/data/region-behaviors/change-level.mjs:66-70, :233-246).
  changeLevel: {
    region: (levels) =>
      levels === 1
        ? "A changeLevel behavior offers a token the other levels its region is on, and with this call's levels the region is on one level, so it would offer none. Sync the stair in a call whose levels are the levels it joins, or that has no levels for every level of the scene."
        : null
  },
  // It teleports a token only into a region that is on one level (client/documents/region.mjs:1639-1641, called
  // without a level at client/data/region-behaviors/teleport-token.mjs:138).
  teleportToken: {
    target: ({ label, levels }) =>
      levels === 1
        ? null
        : `The destination ${label} is on ${levels} levels. Foundry teleports a token only into a region that is on exactly one level: sync that region in a call whose levels name one level.`
  }
});

function refuseKept(fields, at) {
  const keys = Object.keys(fields).filter((key) => key.startsWith("_"));
  if (keys.length > 0) {
    throw refuse(`${keys.join(" and ")} cannot be given: Foundry keeps ${keys.length > 1 ? "them" : "it"} itself.`, at);
  }
}

/**
 * The one bridge-made document a name leads to, or none. Several are refused: the sync could not tell which is meant.
 * @param {any[]} named the bridge-made documents that have the name
 * @param {string} what what they are and share, as it reads after their number
 */
function oneNamed(named, what, at) {
  if (named.length > 1) {
    throw refuse(
      `${named.length} bridge-made ${what} (${named.map((one) => one.id).join(", ")}). Delete all but one in Foundry, or with delete_documents.`,
      at
    );
  }
  return named[0] ?? null;
}

/** A bridge-made region may hold behaviors someone added in Foundry, which a deletion would take along for good. */
function refuseLosingHandMade(deleted) {
  const losing = deleted.flatMap((region) => {
    const byHand = region.behaviors.filter((behavior) => !isManaged(behavior)).map((behavior) => behavior.name);
    return byHand.length > 0 ? [`the region ${region.name} (${region.id}), which holds ${byHand.join(", ")}`] : [];
  });
  if (losing.length > 0) {
    throw refuse(
      `This call does not name ${losing.join("; ")}. The sync deletes a bridge-made region that its call does not name, and with it the behaviors someone added to it in Foundry, which Foundry cannot bring back. Name the region in the call to keep it, or delete it on purpose with delete_documents.`
    );
  }
}

function* referencedTargets(behavior, edit, targets) {
  for (const { key, names } of referenceFields(behavior.type)) {
    if (names !== "Region") continue;
    const value = edit?.[key] === undefined ? behavior._source.system?.[key] : edit[key];
    for (const uuid of [value].flat()) {
      if (typeof uuid !== "string") continue;
      const target = targets.get(foundry.utils.parseUuid(uuid, { relative: behavior })?.uuid);
      if (target && target !== behavior.parent) yield target;
    }
  }
}

/** Check the planned destinations before writing, then the actual ones in case a hook refused a change. */
function deletionConflict(deleted, plans = [], includeInternal = false) {
  if (!deleted.length) return null;
  const targets = new Map(deleted.map((region) => [region.uuid, region]));
  const stale = new Set(plans.flatMap((plan) => plan.stale));
  const edits = new Map(
    plans.flatMap((plan) => (plan.behaviors ?? []).map((b) => [b.document, b.write.wanted.system]))
  );
  for (const scene of game.scenes.values()) {
    for (const region of scene.regions.values()) {
      if (!includeInternal && targets.has(region.uuid)) continue;
      for (const behavior of region.behaviors.values()) {
        if (stale.has(behavior)) continue;
        for (const target of referencedTargets(behavior, edits.get(behavior), targets)) {
          return `The ${behavior.type} behavior ${behavior.id} of the region ${region.name} in ${scene.name} still points to ${target.name} (${target.uuid}). Keep the region or change the destination before deleting it.`;
        }
      }
    }
  }
  return null;
}

/**
 * The bridge-made regions of the scene that have a name once the call is written: the one of the call, under the id
 * it has or is created under, and those of other level sets. A region made by hand is named by its UUID.
 * @param {any} scene
 * @param {{name: string, id: string, document: any}[]} claims the regions of the call
 * @param {any[]} owned the bridge-made regions of the call's level set
 * @param {readonly string[]} levels
 * @returns {(name: string) => {own: Target[], others: Target[]}}
 */
function namedRegions(scene, claims, owned, levels) {
  const count = (onLevels) => levelCount(onLevels, scene.levels.keys());
  return (name) => ({
    own: claims
      .filter((claim) => claim.name === name)
      .map((claim) => ({
        id: claim.id,
        uuid: `${scene.uuid}.Region.${claim.id}`,
        levels: count(levels),
        ...(!claim.document && { proposed: name })
      })),
    others: scene.regions
      .filter((region) => isManaged(region) && region.name === name && !owned.includes(region))
      .map((region) => ({ id: region.id, uuid: region.uuid, levels: count(region.levels) }))
  });
}

/**
 * What a reference of a behavior leads to: the absolute UUID, what the refusal of it calls it, and for a region how
 * many levels it is on. Or the name it gives, where no bridge-made region of the scene has that name yet.
 * @typedef {(value: unknown, names: string | undefined, at: string) => Promise<(Partial<Target> & {uuid: string, label: string}) | {pending: string}>} Resolve
 */

/**
 * A name leads to the region of the call that has it, and else to the one bridge-made region of the scene that has it
 * on another level set.
 * @param {ReturnType<typeof namedRegions>} named
 * @param {any[]} deleted the regions the call deletes
 * @returns {Resolve}
 */
function referenceResolver(named, deleted) {
  return async (value, names, at) => {
    if (names === "Region" && isPlainObject(value) && typeof value.region === "string") {
      const { own, others } = named(value.region);
      if (own.length === 0 && others.length > 1) {
        throw refuse(
          `${others.length} bridge-made regions of this scene are named "${value.region}" (${others.map((one) => one.uuid).join(", ")}). Give the UUID of one in place of its name.`,
          at
        );
      }
      const [found] = [...own, ...others];
      return found ? { ...found, label: `"${value.region}"` } : { pending: value.region };
    }
    if (typeof value !== "string" || value.startsWith(".")) {
      const orName =
        names === "Region" ? ', or {region: "<name>"} for a region of this scene that the bridge made' : "";
      throw refuse(`Give the absolute UUID of a ${names ?? "document"}, such as Scene.<id>.Region.<id>${orName}.`, at);
    }
    const document = await findDocument(value);
    if (!document) throw new MethodError("not_found", `${at}Nothing exists at the UUID ${value}. Nothing was written.`);
    if (names !== undefined && document.documentName !== names) {
      throw refuse(`${value} is a ${document.documentName}, not a ${names}.`, at);
    }
    if (deleted.includes(document)) {
      throw refuse(`${value} is a bridge-made region that this call does not name, so the call deletes it.`, at);
    }
    return {
      uuid: document.uuid,
      label: value,
      ...(document.documentName === "Region" && {
        levels: levelCount(document.levels, document.parent.levels.keys())
      })
    };
  };
}

/** Validate all references before the first write, including targets whose region the call still has to create. */
async function checkedReferences(type, system, resolve, at) {
  const references = [];
  if (!isPlainObject(system)) return references;
  for (const { key, list, names } of referenceFields(type)) {
    const given = system[key];
    if (given === undefined || given === null) continue;
    if (list && !Array.isArray(given)) throw refuse(`system.${key} must be a list.`, at);
    const targets = [];
    for (const [index, value] of (list ? given : [given]).entries()) {
      const place = `${at}system.${key}${list ? `[${index}]` : ""}: `;
      const target = await resolve(value, names, place);
      if (!("pending" in target)) refuseRuled(BEHAVIOR_CHECKS[type]?.target?.(target), place);
      targets.push(target);
    }
    references.push({ key, list, targets });
  }
  return references;
}

/** During preflight a proposed target uses its reserved id. After creation only stored targets get a UUID. */
function referenceData(references, scene = null) {
  const fields = {};
  const pending = [];
  for (const { key, list, targets } of references) {
    const uuids = [];
    for (const target of targets) {
      if ("pending" in target) pending.push({ field: key, region: target.pending });
      else if (target.proposed !== undefined && scene && !scene.regions.has(target.id))
        pending.push({ field: key, region: target.proposed });
      else uuids.push(target.uuid);
    }
    fields[key] = list ? [...new Set(uuids)] : (uuids[0] ?? null);
  }
  return { fields, pending };
}

/** An omitted field can take a waiting name only when it now has exactly one suitable target. */
function waitingTarget(type, name, named) {
  const { own, others } = named(name);
  const [target, ...more] = [...own, ...others];
  const refusal = BEHAVIOR_CHECKS[type]?.target;
  return target && more.length === 0 && !refusal?.({ ...target, label: name }) ? target : null;
}

/**
 * Every check of the behaviors an entry gives, against the bridge-made behaviors of its region. Those someone added
 * in Foundry are never found and never deleted. Reads only.
 * @param {any} region the region the behaviors lie in: the stored one, or the one built for a creation
 * @param {boolean} stored whether the region exists
 * @returns {Promise<{behaviors: BehaviorPlan[], stale: any[]}>}
 */
async function planBehaviors(region, stored, entries, where, { scene, levels, resolve, named }) {
  const kind = kindOf("RegionBehavior");
  const types = systemTypes("RegionBehavior");
  const mine = stored ? region.behaviors.filter(isManaged) : [];
  const own = entries
    .map((entry, index) => ({ entry, where: `${where}.behaviors[${index}]` }))
    .filter(({ entry }) => entry.managed !== false);
  const repeat = firstRepeat(
    own.map(({ entry, where: at }) => ({ key: behaviorKey(entry.type, entry.name), where: at }))
  );
  if (repeat) {
    throw refuse(
      `${repeat.first} and ${repeat.second} are both the behavior ${repeat.key}. The sync finds a behavior of a region by its type and its name: give one of them another name.`
    );
  }
  const behaviors = [];
  for (const { entry, where: place } of own) {
    const at = `${place}: `;
    const { id: _id, managed: _managed, type, name = "", ...fields } = entry;
    refuseKept(fields, at);
    if (!types.includes(type)) throw refuse(unknownType("region behavior type", type, types), at);
    refuseRuled(BEHAVIOR_CHECKS[type]?.region?.(levelCount(levels, scene.levels.keys())), at);
    const key = behaviorKey(type, name);
    const behavior = oneNamed(
      mine.filter((one) => behaviorKey(one.type, one._source.name) === key),
      `behaviors of the region ${region.name} are the ${key}`,
      at
    );
    const references = await checkedReferences(type, fields.system, resolve, at);
    // Resolve omitted destinations in the same write as an explicit edit, including the retry after a veto.
    const kept = behavior ? pendingOf(behavior).filter(({ field }) => fields.system?.[field] === undefined) : [];
    for (const [key, waiting] of Object.entries(Object.groupBy(kept, (one) => one.field))) {
      const current = (absoluteSystem(behavior)[key] ?? []).map((uuid) => ({ uuid }));
      const targets = waiting.map(({ region }) => waitingTarget(type, region, named) ?? { pending: region });
      references.push({ key, list: true, targets: [...current, ...targets] });
    }
    const initial = referenceData(references);
    const stated = { ...fields, name };
    if (references.length > 0 && (fields.system === undefined || isPlainObject(fields.system))) {
      stated.system = { ...fields.system, ...initial.fields };
    }
    const id = behavior?.id ?? foundry.utils.randomID();
    let data = null;
    let write;
    if (behavior) {
      const asked = withoutOwnFlags(kind, stated, behavior._source);
      refuseRuled(rulesOf("RegionBehavior").update?.(behavior, asked, []), at);
      write = await planUpdate(kind, behavior, asked, { where: at, same: sameReferences(behavior) });
    } else {
      const asked = { ...stated, type };
      refuseRuled(rulesOf("RegionBehavior").create?.(asked), at);
      checkAsked(kind, asked, { type, where: at });
      data = { ...structuredClone(asked), _id: id, flags: { ...asked.flags, ...bridgeFlag(initial.pending) } };
      ({ write } = await planBuilt(kind, CONFIG.RegionBehavior.documentClass, data, asked, {
        parent: region,
        where: at,
        same: sameReferences
      }));
    }
    const pending = initial.pending;
    const plan = {
      id,
      name,
      type,
      document: behavior,
      data,
      write: withPending(write, pending),
      pending
    };
    const proposed = references.some(({ targets }) =>
      targets.some((target) => target.proposed !== undefined && target.id !== region.id)
    );
    if (proposed) {
      plan.afterCreate = () => {
        const landed = referenceData(references, scene);
        if (landed.pending.length === initial.pending.length) return plan;
        const pending = landed.pending;
        const wanted = { ...write.wanted, system: { ...write.wanted.system, ...landed.fields } };
        return {
          ...plan,
          pending,
          write: withPending({ ...write, wanted }, pending),
          data: data && {
            ...data,
            system: { ...data.system, ...landed.fields },
            flags: { ...data.flags, ...bridgeFlag(pending) }
          }
        };
      };
    }
    behaviors.push(plan);
  }
  return { behaviors, stale: mine.filter((behavior) => !behaviors.some((plan) => plan.document === behavior)) };
}

/** What an entry gives of the region's own stored data, with its shapes as Foundry stores them. */
function regionAsked(entry, { frame, rect }, at) {
  const { id: _id, managed: _managed, levels: _levels, behaviors: _behaviors, shapes, ...fields } = entry;
  refuseKept(fields, at);
  const stored = shapes.map((shape, index) => {
    const { shape: onCanvas, problems } = shapeOnCanvas(shape, frame, rect);
    if (problems.length > 0) throw refuse(`shapes[${index}]: ${problems.join(" ")}`, at);
    return onCanvas;
  });
  return { ...fields, shapes: stored };
}

/**
 * Every check of one entry, and what it leads to. The region gets the call's levels. Reads only.
 * @returns {Promise<RegionPlan>}
 */
async function planRegion({ entry, where, document, id }, context) {
  const { scene, levels, geometry } = context;
  const at = `${where}: `;
  const kind = kindOf("Region");
  const asked = regionAsked(entry, geometry, at);
  let region = document;
  let data = null;
  let write;
  if (document) {
    // Stored levels that are the call's in another order are no change.
    const fields = sameLevels(document._source.levels, levels) ? asked : { ...asked, levels: [...levels] };
    write = await planUpdate(kind, document, withoutOwnFlags(kind, fields, document._source), { where: at });
  } else {
    const fields = { ...asked, levels: [...levels] };
    checkAsked(kind, fields, { where: at });
    data = { ...structuredClone(fields), _id: id, flags: { ...fields.flags, ...bridgeFlag() } };
    ({ built: region, write } = await planBuilt(kind, CONFIG.Region.documentClass, data, fields, {
      parent: scene,
      where: at
    }));
  }
  const { behaviors, stale } =
    entry.behaviors === undefined
      ? { behaviors: null, stale: [] }
      : await planBehaviors(region, document !== null, entry.behaviors, where, context);
  const deferred = !document && (behaviors ?? []).some((behavior) => behavior.afterCreate);
  return { id, name: entry.name, document, data, write, behaviors, stale, deferred };
}

/**
 * What a behavior that waits for regions by their names is to be written as, with the regions found for some of them.
 * Null when none is found. Reads only.
 * @param {any} region the region the behavior lies in
 * @param {any} behavior
 * @param {Pending[]} pending the names it waits for
 * @param {(Pending & Target)[]} found
 * @returns {Promise<WaitingPlan | null>}
 */
async function waitingPlan(region, behavior, pending, found) {
  if (found.length === 0) return null;
  const names = found.map((one) => one.region);
  const stored = absoluteSystem(behavior);
  const system = {};
  for (const { field, uuid } of found) system[field] = [...new Set([...(system[field] ?? stored[field]), uuid])];
  const at = `The ${behavior.type} behavior ${behavior.id} of the region ${region.name} waits for the region ${names.join(", ")}, which this call makes: `;
  refuseRuled(rulesOf("RegionBehavior").update?.(behavior, { system }, []), at);
  const kind = kindOf("RegionBehavior");
  const write = await planUpdate(kind, behavior, { system }, { where: at, same: sameReferences(behavior) });
  const open = pending.filter((one) => !found.some((hit) => hit.field === one.field && hit.region === one.region));
  return { region, document: behavior, write: withPending(write, open), names, pending, found };
}

/**
 * The behaviors of the scene that wait for a region by its name (see pendingOf) and that the call writes nothing else
 * of, each with the regions its names lead to now. A name leads on once exactly one bridge-made region of the scene
 * has it and the behavior's type takes that region. Until then it stays as it is. Reads only.
 * @param {any} scene
 * @param {RegionPlan[]} plans
 * @param {any[]} deleted the regions the call deletes
 * @param {ReturnType<typeof namedRegions>} named
 * @returns {Promise<WaitingPlan[]>}
 */
async function planWaiting(scene, plans, deleted, named) {
  const written = new Set(
    plans.flatMap((plan) => [...(plan.behaviors ?? []).map((behavior) => behavior.document), ...plan.stale])
  );
  const waiting = [];
  const removed = new Set(deleted);
  for (const region of scene.regions.filter((one) => !removed.has(one))) {
    for (const behavior of region.behaviors.filter((one) => !written.has(one))) {
      const pending = pendingOf(behavior);
      const found = pending.flatMap((one) => {
        const target = waitingTarget(behavior.type, one.region, named);
        return target ? [{ ...one, ...target }] : [];
      });
      const plan = await waitingPlan(region, behavior, pending, found);
      if (plan) waiting.push(plan);
    }
  }
  return waiting;
}

/**
 * The waiting behaviors as they are to be written once the regions of the call are created. Foundry creates nothing,
 * and throws nothing, for a region a hook refuses: a name of such a region stays open.
 * @param {any} scene
 * @param {WaitingPlan[]} waiting
 */
async function landedWaiting(scene, waiting) {
  const landed = [];
  for (const plan of waiting) {
    const found = plan.found.filter((one) => scene.regions.has(one.id));
    const kept =
      found.length === plan.found.length ? plan : await waitingPlan(plan.region, plan.document, plan.pending, found);
    if (kept) landed.push(kept);
  }
  return landed;
}

/**
 * Every check of a sync, and what it leads to. Reads only.
 * @returns {Promise<Plan>}
 */
export async function planRegionSync(scene, { frame, levels = [], regions }) {
  checkLevels(scene, levels);
  const sceneLevels = [...scene.levels.keys()];
  const rect = sceneRect(scene);
  const entries = ownedEntries(regions, levels, sceneLevels, "regions").map(({ entry, index }) => ({
    entry,
    name: entry.name,
    where: `regions[${index}]`
  }));
  const repeat = firstRepeat(entries.map(({ name, where }) => ({ key: name, where })));
  if (repeat) {
    throw refuse(
      `${repeat.first} and ${repeat.second} are both named "${repeat.key}". The sync finds a region by its name: give each another name.`
    );
  }
  const owned = scene.regions.filter((region) => replacedBySync(region, levels, sceneLevels));
  const claims = entries.map(({ entry, name, where }) => {
    const document = oneNamed(
      owned.filter((region) => region.name === name),
      `regions of this level set are named "${name}"`,
      `${where}: `
    );
    // A new region is created under an id made here, so that a behavior of the same call can name it.
    return { entry, name, where, document, id: document?.id ?? foundry.utils.randomID() };
  });
  const deleted = owned.filter((region) => !claims.some((claim) => claim.document === region));
  refuseLosingHandMade(deleted);
  const named = namedRegions(scene, claims, owned, levels);
  const context = {
    scene,
    levels,
    geometry: { frame: frame ?? sceneFrame(rect), rect },
    named,
    resolve: referenceResolver(named, deleted)
  };
  const plans = [];
  for (const claim of claims) plans.push(await planRegion(claim, context));
  const conflict = deletionConflict(deleted, plans);
  if (conflict) throw refuse(conflict);
  const names = new Set(claims.map((claim) => claim.name));
  // A region of the same name on another level set is no double of an entry: every floor may have its stairs.
  const handPlaced = scene.regions
    .filter(
      (region) => !isManaged(region) && names.has(region.name) && sameLevelSet(region.levels, levels, sceneLevels)
    )
    .map((region) => ({ id: region.id, name: region.name }));
  return { regions: plans, deleted, handPlaced, waiting: await planWaiting(scene, plans, deleted, named) };
}

/** What became of a behavior of an entry, read from its region under the id of its plan. */
function behaviorOutcome(plan, region, before) {
  const behavior = region.behaviors.get(plan.id);
  const stored = behavior ? pendingOf(behavior) : plan.pending;
  const pending = stored.length > 0 ? { pending: stored.map((one) => one.region) } : {};
  if (!behavior) return { name: plan.name, type: plan.type, created: false, error: NOT_CREATED, ...pending };
  return {
    id: behavior.id,
    name: behavior._source.name,
    type: behavior.type,
    created: !plan.document,
    ...writeOutcome(plan.write, before.get(plan.document) ?? {}, behavior._source),
    ...pending
  };
}

/** What became of an entry, read from the scene under the id of its plan. */
function regionOutcome(plan, scene, before) {
  const region = scene.regions.get(plan.id);
  if (!region) return { name: plan.name, created: false, error: NOT_CREATED };
  return {
    id: region.id,
    name: region.name,
    created: !plan.document,
    ...writeOutcome(plan.write, before.get(plan.document) ?? {}, region._source),
    ...(plan.behaviors && {
      behaviors: plan.behaviors.map((behavior) => behaviorOutcome(behavior, region, before)),
      removedBehaviors: plan.stale.filter((behavior) => !region.behaviors.has(behavior.id)).length
    })
  };
}

/** Whether the sync wrote anything of a region that was there before: its own data, or a behavior of it. */
const wasUpdated = (region) =>
  !region.created &&
  !region.error &&
  (wrote(region) || (region.behaviors ?? []).some(wrote) || region.removedBehaviors > 0);

/** The result of a sync, and what a failed one says was written: all of it read from the stored data. */
function resultOf(scene, plan, before) {
  const regions = plan.regions.map((region) => regionOutcome(region, scene, before));
  const resolved = plan.waiting.map((waiting) => ({
    id: waiting.document.id,
    type: waiting.document.type,
    region: { id: waiting.region.id, name: waiting.region.name },
    names: waiting.names,
    ...writeOutcome(waiting.write, before.get(waiting.document), waiting.document._source)
  }));
  return {
    created: regions.filter((region) => region.created).length,
    updated: regions.filter(wasUpdated).length,
    deleted: plan.deleted.filter((region) => !scene.regions.has(region.id)).length,
    regions,
    ...(resolved.length > 0 && { resolved }),
    ...(plan.handPlaced.length > 0 && { handPlaced: plan.handPlaced }),
    sceneId: scene.id,
    sceneName: scene.name
  };
}

/** What the stored data shows of a plan after a write that threw: Foundry may have applied a part of it. */
function describeWritten({ regions, resolved = [], deleted }, changedLinks) {
  const behaviorPart = (regionName, behavior) =>
    writtenPart(`behavior of the region ${regionName}`, { ...behavior, name: behavior.name || behavior.type });
  return writtenBefore([
    ...regions.flatMap((region) => [
      ...writtenPart("region", region),
      ...(region.behaviors ?? []).flatMap((behavior) => behaviorPart(region.name, behavior)),
      ...(region.removedBehaviors > 0
        ? [`${region.removedBehaviors} behaviors of the region ${region.name} deleted`]
        : [])
    ]),
    ...resolved.flatMap((one) => behaviorPart(one.region.name, { ...one, name: "", created: false })),
    ...changedLinks,
    ...(deleted > 0 ? [`${deleted} regions deleted`] : [])
  ]);
}

const some = (list, send) => list.length > 0 && send(list);

/** Keep siblings in entry order when one behavior has to wait for its destination region. */
function createRegions(scene, regions) {
  const data = regions
    .filter((region) => !region.document)
    .map((region) => ({
      ...structuredClone(region.data),
      behaviors: region.deferred ? [] : (region.behaviors ?? []).map((behavior) => structuredClone(behavior.data))
    }));
  return some(data, (data) => CONFIG.Region.documentClass.createDocuments(data, { parent: scene, keepId: true }));
}

/** The remaining behavior writes, against parents and destinations that now exist. */
function regionSteps(scene, plan) {
  const Region = CONFIG.Region.documentClass;
  const Behavior = CONFIG.RegionBehavior.documentClass;
  return [
    {
      what: "updating the regions",
      run: () => some(updatesOf(plan.regions), (updates) => Region.updateDocuments(updates, { parent: scene }))
    },
    ...plan.regions.flatMap(({ name, id, document, deferred, behaviors, stale }) => {
      const parent = document ?? (deferred && scene.regions.get(id));
      if (!parent) return [];
      return [
        {
          what: `creating the behaviors of the region ${name}`,
          run: () =>
            some(
              (behaviors ?? []).flatMap((behavior) => (behavior.document ? [] : [structuredClone(behavior.data)])),
              (data) => Behavior.createDocuments(data, { parent, keepId: true })
            )
        },
        {
          what: `updating the behaviors of the region ${name}`,
          run: () => some(updatesOf(behaviors ?? []), (updates) => Behavior.updateDocuments(updates, { parent }))
        },
        {
          what: `deleting behaviors of the region ${name}`,
          run: () =>
            some(
              stale.map((behavior) => behavior.id),
              (ids) => Behavior.deleteDocuments(ids, { parent })
            )
        }
      ];
    })
  ];
}

async function deleteBatch(scene, regions) {
  await CONFIG.Region.documentClass.deleteDocuments(
    regions.map((region) => region.id),
    { parent: scene }
  );
  const retained = regions.filter((region) => scene.regions.has(region.id));
  if (retained.length) {
    throw new Error(
      `The following regions still exist after deletion: ${retained.map((region) => region.name).join(", ")}`
    );
  }
}

/** A hook can veto any one deletion. Remove sources before destinations, in batches with no incoming links. */
async function deleteRegions(scene, deleted) {
  const conflict = deletionConflict(deleted);
  if (conflict) throw new Error(conflict);
  const targets = new Map(deleted.map((region) => [region.uuid, region]));
  const incoming = new Map(deleted.map((region) => [region, 0]));
  const outgoing = new Map();
  for (const region of deleted) {
    const links = [...region.behaviors.values()].flatMap((behavior) => [...referencedTargets(behavior, null, targets)]);
    outgoing.set(region, links);
    for (const target of links) incoming.set(target, incoming.get(target) + 1);
  }
  let batch = deleted.filter((region) => !incoming.get(region));
  while (batch.length) {
    await deleteBatch(scene, batch);
    const next = [];
    for (const region of batch) {
      targets.delete(region.uuid);
      for (const target of outgoing.get(region)) {
        const count = incoming.get(target) - 1;
        incoming.set(target, count);
        if (!count) next.push(target);
      }
    }
    batch = next;
  }
  if (!targets.size) return;

  // A cycle has no first source. Remove its internal links, preserving all other destinations.
  const remaining = [...targets.values()];
  for (const parent of remaining) {
    const updates = [];
    for (const behavior of parent.behaviors.values()) {
      if (!isManaged(behavior) || behavior.type !== "teleportToken") continue;
      const { destinations } = absoluteSystem(behavior);
      const kept = destinations.filter((uuid) => uuid === parent.uuid || !targets.has(uuid));
      if (kept.length !== destinations.length) updates.push({ _id: behavior.id, system: { destinations: kept } });
    }
    if (updates.length) await CONFIG.RegionBehavior.documentClass.updateDocuments(updates, { parent });
  }
  const link = deletionConflict(remaining, [], true);
  if (link) throw new Error(link);
  await deleteBatch(scene, remaining);
}

/**
 * The Foundry calls that come after regionSteps: the behaviors that waited for a region of this call, then the
 * deletion of regions, last so that a call that fails earlier has deleted none.
 */
function closingSteps(scene, plan) {
  const Behavior = CONFIG.RegionBehavior.documentClass;
  const waitingIn = new Map();
  for (const waiting of plan.waiting)
    waitingIn.set(waiting.region, [...(waitingIn.get(waiting.region) ?? []), waiting]);
  return [
    ...[...waitingIn].map(([parent, waiting]) => ({
      what: `writing the destinations the region ${parent.name} waited for`,
      run: () => some(updatesOf(waiting), (updates) => Behavior.updateDocuments(updates, { parent }))
    })),
    {
      what: "deleting the regions the call does not name",
      run: () => some(plan.deleted, (deleted) => deleteRegions(scene, deleted))
    }
  ];
}

/**
 * Writes a plan, and reports each entry from the stored data.
 * @param {any} scene
 * @param {Plan} plan
 */
export async function writeRegionSync(scene, plan) {
  const before = new Map();
  const existing = [...plan.regions, ...plan.regions.flatMap((region) => region.behaviors ?? []), ...plan.waiting];
  for (const { document } of existing) if (document) before.set(document, document.toObject());
  const links = new Map();
  for (const region of plan.deleted) {
    for (const behavior of region.behaviors.values()) {
      if (behavior.type === "teleportToken") links.set(behavior, absoluteSystem(behavior).destinations);
    }
  }
  const describe = (written) => () => {
    const changed = [...links].flatMap(([behavior, previous]) =>
      scene.regions.has(behavior.parent.id) && !sameData(previous, absoluteSystem(behavior).destinations)
        ? [`destinations of ${behavior.parent.name} (${behavior.id}) changed`]
        : []
    );
    return describeWritten(resultOf(scene, written, before), changed);
  };
  await runSteps([{ what: "creating the regions", run: () => createRegions(scene, plan.regions) }], describe(plan));
  const regions = plan.regions.map((region) => ({
    ...region,
    behaviors: region.behaviors?.map((behavior) => behavior.afterCreate?.() ?? behavior) ?? null
  }));
  const current = { ...plan, regions };
  await runSteps(regionSteps(scene, current), describe(current));
  const landed = { ...current, waiting: await landedWaiting(scene, plan.waiting) };
  await runSteps(closingSteps(scene, landed), describe(landed));
  return resultOf(scene, landed, before);
}
