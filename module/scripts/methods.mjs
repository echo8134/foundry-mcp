import { getActor, listActors } from "./actor-methods.mjs";
import { deleteActors, ensureActor, planActor, planActorDeletion } from "./actor-writes.mjs";
import { getDocument, listDocuments } from "./document-methods.mjs";
import {
  createDocuments,
  deleteDocuments,
  planChanges,
  planCreations,
  planDeletion,
  updateDocuments
} from "./document-writes.mjs";
import { MethodError } from "./errors.mjs";
import { folderPath, folderScope } from "./folders.mjs";
import { canvasToFrame, frameToCanvas, pathsToSegments } from "./geometry.mjs";
import { lightData, lightFields } from "./light-data.mjs";
import { regionFields } from "./region-data.mjs";
import { planRegionSync, writeRegionSync } from "./region-methods.mjs";
import {
  canvasOverflow,
  gridTypeName,
  levelFields,
  planSceneChanges,
  scenesNamed,
  touchesGeometry,
  touchesThumbnail,
  unknownSceneFields
} from "./scene-data.mjs";
import { drawLights, drawRegions, drawTokens, drawWalls } from "./scene-drawing.mjs";
import { getSchema } from "./schema-methods.mjs";
import { FLAG_SCOPE, isManaged, isOnLevel, ownedEntries, replacedBySync } from "./scope.mjs";
import { storedTokenData, tokenFields } from "./token-data.mjs";
import {
  deleteTokens,
  editableToken,
  placeTokens,
  preparePlacement,
  prepareUpdate,
  updateTokens
} from "./token-methods.mjs";
import { classifyWall, wallFields } from "./wall-kinds.mjs";
import {
  checkLevels,
  createMissingFolders,
  findFolder,
  folderRecords,
  loadTexture,
  resolveScene,
  sceneFrame,
  sceneRect
} from "./world.mjs";
import { createWriteQueue } from "./write-queue.mjs";

const THUMBNAIL_PENDING = "thumbnailPending";
const DEFAULT_MAX_SIZE = 1568;
export const QUEUE_BUDGET_MS = {
  create_walls: 25_000,
  delete_walls: 25_000,
  sync_walls: 25_000,
  sync_lights: 25_000,
  sync_regions: 25_000,
  ensure_scene: 85_000,
  place_tokens: 25_000,
  update_tokens: 25_000,
  delete_tokens: 25_000,
  ensure_actor: 85_000,
  delete_actors: 25_000,
  create_documents: 85_000,
  update_documents: 85_000,
  delete_documents: 25_000
};

function scenePath(scene, folders) {
  return folderPath(folders, scene.folder?.id ?? null) ?? [];
}

async function getScene({ sceneId, tokens: tokenIds = [] }) {
  const scene = resolveScene(sceneId);
  const missing = tokenIds.filter((id) => !scene.tokens.has(id));
  if (missing.length > 0) {
    throw new MethodError(
      "not_found",
      `The scene ${scene.name} has no token with the id ${missing.join(", ")}. The token ids are in this tool's tokens list.`
    );
  }
  const rect = sceneRect(scene);
  const frame = sceneFrame(rect);
  const { grid } = scene;
  return {
    id: scene.id,
    name: scene.name,
    navName: scene.navName ?? "",
    folder: scenePath(scene, folderRecords("Scene")),
    active: scene.active,
    viewed: canvas.scene?.id === scene.id,
    frame,
    shiftX: scene.shiftX ?? 0,
    shiftY: scene.shiftY ?? 0,
    grid: { type: gridTypeName(grid.type), size: grid.size, distance: grid.distance, units: grid.units },
    background: { src: scene.initialLevel?.background?.src ?? null },
    levels: scene.levels.map((level) => levelFields(level, scene.initialLevel?.id)),
    walls: scene.walls.map((wall) => {
      const [x1, y1] = canvasToFrame([wall.c[0], wall.c[1]], frame, rect);
      const [x2, y2] = canvasToFrame([wall.c[2], wall.c[3]], frame, rect);
      return {
        id: wall.id,
        c: [x1, y1, x2, y2],
        kind: classifyWall(wall),
        door: wall.door,
        ds: wall.ds,
        levels: [...wall.levels],
        managed: isManaged(wall)
      };
    }),
    // AmbientLightDocument#prepareDerivedData clamps x and y to the canvas (client/documents/ambient-light.mjs).
    lights: scene.lights.map((light) => ({
      id: light.id,
      at: canvasToFrame([light._source.x, light._source.y], frame, rect),
      levels: [...light.levels],
      ...lightFields(light),
      managed: isManaged(light)
    })),
    tokens: scene.tokens.map((token) => tokenFields(token, frame, rect)),
    tokenData: tokenIds.map((id) => editableToken(storedTokenData(scene.tokens.get(id), frame, rect))),
    regions: scene.regions.map((region) => regionFields(region, frame, rect))
  };
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The rendered scene image could not be decoded."));
    image.src = src;
  });
}

/**
 * The images Scene#createThumbnail draws for a level, each with what a refusal calls it: the level's own background
 * and foreground, and those of the levels shown with it (Scene#_configureLevelTextures,
 * client/documents/scene.mjs:921-941, Level#isVisible at client/documents/level.mjs:37-43).
 * @returns {[string, string][]}
 */
function levelImages(scene, level) {
  const shown = [...level.visibility.levels].flatMap((id) => scene.levels.get(id) ?? []);
  return [
    ["scene's background image", level.background?.src],
    ["scene's foreground image", level.foreground?.src],
    ...shown.flatMap((other) => [
      [`background image of the level ${other.name}, which is shown with it,`, other.background?.src],
      [`foreground image of the level ${other.name}, which is shown with it,`, other.foreground?.src]
    ])
  ].filter(([, src]) => src);
}

/**
 * The scene as Scene#createThumbnail renders one of its levels: the one it is given, and the initial level without
 * one (client/documents/scene.mjs:1711-1713). It draws the level's images as the canvas places them. Without a level
 * the walls, lights, tokens and regions of every level are drawn over it, and with one only those on that level.
 */
async function getSceneImage({
  sceneId,
  maxSize = DEFAULT_MAX_SIZE,
  level: levelId,
  showWalls = false,
  showLights = false,
  showTokens = false,
  showRegions = false
}) {
  const scene = resolveScene(sceneId);
  if (levelId !== undefined) checkLevels(scene, [levelId]);
  const level = levelId === undefined ? scene.initialLevel : scene.levels.get(levelId);
  // A scene whose levels were all deleted has no initial level (client/documents/level.mjs:101-103), and
  // Scene#createThumbnail throws without one (client/documents/scene.mjs:1712-1714).
  if (!level) {
    throw new MethodError(
      "invalid_params",
      `The scene ${scene.name} has no levels. Foundry renders a scene by one of its levels: create one with create_documents (type Level, parent the scene).`
    );
  }
  const rect = sceneRect(scene);
  const scale = Math.min(1, maxSize / Math.max(rect.width, rect.height));
  const width = Math.max(1, Math.round(rect.width * scale));
  const height = Math.max(1, Math.round(rect.height * scale));

  // Scene#createThumbnail draws no mesh for a texture that did not load (client/documents/scene.mjs:1756-1758).
  for (const [which, image] of levelImages(scene, level)) {
    if (!(await loadTexture(image))) {
      throw new MethodError("foundry_error", `The ${which} ${image} could not be loaded.`);
    }
  }

  let thumb;
  try {
    ({ thumb } = await scene.createThumbnail({
      level: level.id,
      width,
      height,
      format: "image/webp",
      quality: 0.9
    }));
  } catch (error) {
    throw new MethodError("foundry_error", `Foundry could not render the scene: ${error.message}`);
  }

  const surface = document.createElement("canvas");
  surface.width = width;
  surface.height = height;
  const context = surface.getContext("2d");
  context.fillStyle = level.background?.color ?? "#999999";
  context.fillRect(0, 0, width, height);
  context.drawImage(await loadImage(thumb), 0, 0, width, height);
  const view = { rect, grid: scene.grid, width, height };
  const onLevel = (placed) => levelId === undefined || isOnLevel(placed, levelId);
  // A token is on the one level it names (TokenDocument#locatedInLevel, client/documents/token.mjs:413-417).
  const tokenOnLevel = (token) => levelId === undefined || token.level === levelId;
  if (showRegions) drawRegions(context, scene.regions.filter(onLevel), view);
  if (showWalls) drawWalls(context, scene.walls.filter(onLevel), view);
  if (showLights) drawLights(context, scene.lights.filter(onLevel), view);
  if (showTokens) drawTokens(context, scene.tokens.filter(tokenOnLevel), view);

  const dataUrl = surface.toDataURL("image/webp", 0.9);
  const [, mimeType, data] = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl) ?? [];
  if (!data) throw new MethodError("foundry_error", "The browser could not encode the scene image.");
  return { mimeType, data, frame: { width, height }, background: Boolean(level.background?.src) };
}

const sceneLevelIds = (scene) => [...scene.levels.keys()];

function checkAnimations(lights) {
  for (const { animation, negative } of lights) {
    if (animation === undefined) continue;
    const table = negative ? CONFIG.Canvas.darknessAnimations : CONFIG.Canvas.lightAnimations;
    if (!Object.hasOwn(table, animation.type)) {
      const kind = negative ? "darkness source" : "light";
      throw new MethodError(
        "invalid_params",
        `Unknown animation "${animation.type}" for a ${kind}. Use one of: ${Object.keys(table).join(", ")}.`
      );
    }
  }
}

function buildWalls(scene, { frame, paths, levels = [] }) {
  const { segments, skipped, unstorable } = pathsToSegments(
    paths,
    frame ?? sceneFrame(sceneRect(scene)),
    sceneRect(scene)
  );
  if (unstorable) {
    throw new MethodError(
      "invalid_params",
      `A wall coordinate is too large once converted to scene pixels (the bridge stores only safe integers): [${unstorable.join(", ")}].`
    );
  }
  const data = segments.map(({ c, kind, state }) => ({
    c,
    levels,
    flags: { [FLAG_SCOPE]: { managed: true } },
    ...wallFields(kind, scene.grid.distance, state)
  }));
  return { data, skipped };
}

function buildLights(scene, { frame, lights, levels = [] }) {
  const rect = sceneRect(scene);
  return lights.map((light) => {
    const point = frameToCanvas(light.at, frame ?? sceneFrame(rect), rect);
    if (!point.every(Number.isSafeInteger)) {
      throw new MethodError(
        "invalid_params",
        `A light position is too large once converted to scene pixels (the bridge stores only safe integers): [${point.join(", ")}].`
      );
    }
    return lightData(light, point, levels, { [FLAG_SCOPE]: { managed: true } });
  });
}

/**
 * Foundry skips a document that fails validation or that a hook refuses, on create and on delete, and resolves with
 * the rest (client/data/client-backend.mjs, #preCreateDocumentArray and #preDeleteDocumentArray).
 */
async function undoCreate(scene, documentName, created, noun, reason) {
  const ids = created.map((document) => document.id);
  let removedIds = [];
  let failure = null;
  try {
    if (ids.length > 0)
      removedIds = (await scene.deleteEmbeddedDocuments(documentName, ids)).map((document) => document.id);
  } catch (error) {
    failure = error;
  }
  const removed = removedIds.length;
  const remaining = ids.filter((id) => !removedIds.includes(id));
  const left = remaining.length;
  let outcome = `The ${ids.length} it did create were deleted again`;
  if (failure) {
    outcome = `The ${ids.length} it did create could not be deleted again (${failure.message})`;
  } else if (left > 0) {
    outcome = `Only ${removed} of the ${ids.length} it did create were deleted again (Foundry skips a deletion that a hook refuses)`;
  }
  if (left > 0) {
    outcome += `; ${left} remain in the scene. They are flagged as bridge-made, so the next sync of the same level set removes them (ids ${remaining.join(", ")})`;
  }
  throw new MethodError("foundry_error", `${reason} ${outcome}, and the existing ${noun} were left in place.`);
}

const checkWallRequest = (scene, { levels = [] }) => checkLevels(scene, levels);

function checkLightRequest(scene, request) {
  const { levels = [], lights } = request;
  checkLevels(scene, levels);
  const owned = ownedEntries(lights, levels, sceneLevelIds(scene), "lights").map(({ entry }) => entry);
  checkAnimations(owned);
  return { ...request, lights: owned };
}

async function createWalls({ scene, request }) {
  const { data, skipped } = buildWalls(scene, request);
  const target = { sceneId: scene.id, sceneName: scene.name };
  if (data.length === 0) return { created: 0, requested: 0, ids: [], skipped, ...target };
  const created = await scene.createEmbeddedDocuments("Wall", data);
  return { created: created.length, requested: data.length, ids: created.map((wall) => wall.id), skipped, ...target };
}

async function syncWalls({ scene, request }) {
  const { data, skipped } = buildWalls(scene, request);
  if (request.paths.length > 0 && data.length === 0) {
    throw new MethodError(
      "invalid_params",
      "Every segment of the given paths collapses to a point at this frame, so there is nothing to draw. Nothing was changed. Check the frame, or pass empty paths to remove the bridge-made walls."
    );
  }
  return { ...(await replaceManaged(scene, request, "Wall", "walls", data)), skipped };
}

async function syncLights({ scene, request }) {
  return replaceManaged(scene, request, "AmbientLight", "lights", buildLights(scene, request));
}

async function replaceManaged(scene, { levels = [] }, documentName, noun, data) {
  const owned = scene[noun].filter((doc) => replacedBySync(doc, levels, sceneLevelIds(scene)));
  const variants = owned.filter((doc) => [doc.flags?.["foundry-my-modules"]?.variant].flat().some(Boolean));
  if (variants.length) {
    throw new MethodError(
      "invalid_params",
      `Replacing these ${noun} would discard their Table Tools variants: ${variants.map((doc) => doc.id).join(", ")}. Edit them in Foundry. Nothing was written.`
    );
  }
  // Create first. Once any originals are gone, rolling back would leave a hole in the scene.
  const replaced = owned.map((doc) => doc.id);
  const created = data.length ? await scene.createEmbeddedDocuments(documentName, data) : [];
  if (created.length < data.length) {
    await undoCreate(
      scene,
      documentName,
      created,
      noun,
      `Foundry created ${created.length} of ${data.length} ${noun}: it skips one that fails its validation or that a hook refuses.`
    );
  }
  const deleted = replaced.length ? await scene.deleteEmbeddedDocuments(documentName, replaced) : [];
  const ids = created.map((doc) => doc.id);
  if (deleted.length !== replaced.length) {
    const removed = new Set(deleted.map((doc) => doc.id));
    const remaining = replaced.filter((id) => !removed.has(id));
    const reason = `Foundry deleted ${deleted.length} of ${replaced.length} old ${noun}. Still present: ${remaining.join(", ")}.`;
    if (!deleted.length && created.length) await undoCreate(scene, documentName, created, noun, reason);
    throw new MethodError("foundry_error", `${reason} Created ${ids.length} ${noun}. Check get_scene before retrying.`);
  }
  return { deleted: deleted.length, created: ids.length, ids, sceneId: scene.id, sceneName: scene.name };
}

async function deleteWalls({ scene, request: { ids, all } }) {
  const existing = all ? scene.walls.map((wall) => wall.id) : ids.filter((id) => scene.walls.has(id));
  const target = { sceneId: scene.id, sceneName: scene.name };
  if (existing.length === 0) return { deleted: 0, ...target };
  const deleted = await scene.deleteEmbeddedDocuments("Wall", existing);
  return { deleted: deleted.length, ...target };
}

async function listScenes({ folder }) {
  const folders = folderRecords("Scene");
  const scope = folderScope(folders, folder);
  if (!scope) throw new MethodError("not_found", `No scene folder at path ${JSON.stringify(folder)}.`);
  const scenes = game.scenes
    .map((scene) => ({ scene, path: scenePath(scene, folders) }))
    .filter(({ path }) => scope.inScope(path))
    .map(({ scene, path }) => {
      const { grid } = scene;
      return {
        id: scene.id,
        name: scene.name,
        navName: scene.navName ?? "",
        folder: path,
        active: scene.active,
        viewed: canvas.scene?.id === scene.id,
        width: scene.width,
        height: scene.height,
        shiftX: scene.shiftX ?? 0,
        shiftY: scene.shiftY ?? 0,
        grid: { type: gridTypeName(grid.type), size: grid.size, distance: grid.distance, units: grid.units },
        background: { src: scene.initialLevel?.background?.src ?? null },
        walls: { total: scene.walls.size, managed: scene.walls.filter(isManaged).length },
        lights: { total: scene.lights.size, managed: scene.lights.filter(isManaged).length },
        tokens: { total: scene.tokens.size, managed: scene.tokens.filter(isManaged).length }
      };
    });
  return { folders: scope.folders, scenes };
}

function findSceneToEnsure({ sceneId, name, folder = [] }, lookupFolderId) {
  if (sceneId) {
    const scene = game.scenes.get(sceneId);
    if (!scene) throw new MethodError("not_found", `No scene with id ${sceneId}.`);
    return scene;
  }
  if (lookupFolderId === undefined) return null;
  const records = game.scenes.map((scene) => ({ scene, name: scene.name, folderId: scene.folder?.id ?? null }));
  const matches = scenesNamed(records, name, lookupFolderId);
  if (matches.length > 1) {
    const where = folder.length > 0 ? `folder ${JSON.stringify(folder)}` : "the root";
    const ids = matches.map((match) => match.scene.id).join(", ");
    throw new MethodError(
      "invalid_params",
      `${matches.length} scenes named "${name}" in ${where} (${ids}). Pass a sceneId.`
    );
  }
  return matches[0]?.scene ?? null;
}

async function checkEnsureSceneInput(input) {
  const { folder, background, weather } = input;
  const unknown = unknownSceneFields(input);
  if (unknown.length > 0) {
    throw new MethodError(
      "invalid_params",
      `This Foundry module does not know the ensure_scene field${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}. The Foundry tab probably still runs an older module than the server: reload Foundry (F5) and call again.`
    );
  }
  if (folder) findFolder("Scene", folder);
  if (weather && !Object.hasOwn(CONFIG.weatherEffects, weather)) {
    throw new MethodError(
      "invalid_params",
      `Unknown weather "${weather}". Use one of: ${Object.keys(CONFIG.weatherEffects).join(", ")}, or "" for none.`
    );
  }
  if (background && !(await loadTexture(background.src))) {
    throw new MethodError("invalid_params", `The background image ${background.src} could not be loaded.`);
  }
  return input;
}

/**
 * Foundry rescales grid.size by the map's average scale when a repositioning update carries none
 * (client/documents/scene.mjs, #repositionObjects).
 */
const withGridSize = (changes, stored) => ({
  ...changes,
  grid: { ...changes.grid, size: changes.grid?.size ?? stored.grid.size }
});

/** Measured on a clone with the changes, as #repositionObjects measures them (client/documents/scene.mjs). */
function checkInsideCanvas(existing, changes) {
  const probe = existing
    ? existing.clone(withGridSize(changes, existing._source))
    : new CONFIG.Scene.documentClass({ name: "dimensions", ...changes });
  const { dimensions } = probe;
  if (!dimensions) {
    throw new MethodError(
      "foundry_error",
      "Foundry could not work out the scene dimensions for this change (its data preparation failed, see the browser console), so the map could not be checked against the canvas. Nothing was changed."
    );
  }
  const messages = canvasOverflow(dimensions, { x: probe.shiftX ?? 0, y: probe.shiftY ?? 0 }).map(
    ({ axis, shift, over, min, max }) => {
      const name = `shift${axis.toUpperCase()}`;
      return `${name} ${shift} would leave ${Number(over.toFixed(1))} px of the map outside the canvas, where Foundry does not draw it and tokens cannot go. With the width, height, padding and grid this call leaves, ${name} can be from ${min} to ${max}: lower the shift or raise padding.`;
    }
  );
  if (messages.length > 0) throw new MethodError("invalid_params", `Nothing was changed. ${messages.join(" ")}`);
}

/** Foundry renders a thumbnail itself only in Scene#_preCreate with a background, never on update (client/documents/scene.mjs). */
async function refreshThumbnail(scene) {
  const src = scene.initialLevel?.background?.src;
  if (!src) return;
  if (!(await loadTexture(src))) {
    throw new MethodError(
      "foundry_error",
      `The scene was saved but its background image ${src} could not be loaded, so no thumbnail was rendered. Run the call again once the image loads.`
    );
  }
  let thumb;
  try {
    ({ thumb } = await scene.createThumbnail());
  } catch (error) {
    throw new MethodError(
      "foundry_error",
      `The scene was saved but Foundry could not render its thumbnail: ${error.message}`
    );
  }
  await scene.update({ thumb, flags: { [FLAG_SCOPE]: { [THUMBNAIL_PENDING]: false } } }, { diff: false });
}

async function ensureScene(input) {
  const place = findFolder("Scene", input.folder ?? []);
  const existing = findSceneToEnsure(input, place.missing.length === 0 ? place.id : undefined);
  if (!existing && (input.width === undefined || input.height === undefined)) {
    throw new MethodError("invalid_params", "Creating a scene needs width and height.");
  }

  const current = existing
    ? { scene: existing._source, level: existing.initialLevel._source }
    : { scene: {}, level: {} };
  const geometry = planSceneChanges({ ...input, folder: undefined }, current);
  if (touchesGeometry(geometry.changed)) checkInsideCanvas(existing, geometry.scene);

  const folderId = input.folder === undefined ? undefined : await createMissingFolders("Scene", place);
  const wantedFields = { ...input, folder: folderId };
  const plan = planSceneChanges(wantedFields, current);
  // Set in the same write as the change, so a crash or a failed render leaves the marker for the next run.
  const hasBackground = Boolean(input.background?.src ?? current.level.background?.src);
  if (hasBackground && touchesThumbnail(plan.changed))
    plan.scene.flags = { [FLAG_SCOPE]: { [THUMBNAIL_PENDING]: true } };

  let scene = existing;
  if (!scene) {
    scene = await foundry.documents.Scene.create({ ...plan.scene, active: false });
  } else if (Object.keys(plan.scene).length > 0) {
    const reposition = touchesGeometry(plan.changed);
    if (reposition) plan.scene.grid = withGridSize(plan.scene, scene._source).grid;
    await scene.update(plan.scene, reposition ? { autoReposition: true } : {});
  }
  if (Object.keys(plan.level).length > 0) {
    await scene.updateEmbeddedDocuments("Level", [{ _id: scene.initialLevel.id, ...plan.level }]);
  }
  const pending = scene.flags?.[FLAG_SCOPE]?.[THUMBNAIL_PENDING] === true;
  if (pending || !scene.thumb) await refreshThumbnail(scene);

  // Foundry may drop or round a given value, for example darknessLevel under darknessLock (Scene#_preUpdate,
  // client/documents/scene.mjs).
  const unapplied = planSceneChanges(wantedFields, { scene: scene._source, level: scene.initialLevel._source }).changed;
  return {
    id: scene.id,
    name: scene.name,
    folder: scenePath(scene, folderRecords("Scene")),
    created: !existing,
    changed: plan.changed.filter((key) => !unapplied.includes(key)),
    unapplied
  };
}

const writeQueue = createWriteQueue({ fail: (message) => new MethodError("foundry_error", message) });
// prepare may run beside a running call, so it must only read.
const serialised = (name, prepare, run) => (params) =>
  writeQueue.submit(name, QUEUE_BUDGET_MS[name], () => prepare(params), run);

/**
 * A write that plans first. The plan runs every check and reads only, so it is made once before the call waits for its
 * turn, to refuse a bad request at once, and again when its turn comes: a write queued before it may have created,
 * changed or deleted what the first plan was made on.
 */
const planned = (name, plan, write) =>
  serialised(
    name,
    async (params) => {
      await plan(params);
      return params;
    },
    async (params) => write(await plan(params), params)
  );

const onScene =
  (check) =>
  ({ sceneId, ...request }) => {
    const scene = resolveScene(sceneId);
    return { scene, request: check?.(scene, request) ?? request };
  };

/**
 * A planned write on a scene. As with onScene, the scene a call without sceneId means is the one of the moment the
 * call arrives: the Gamemaster may view another by the time its turn comes.
 */
const plannedOnScene = (name, plan, write) =>
  serialised(
    name,
    async (params) => {
      const fixed = onScene()(params);
      await plan(fixed.scene, fixed.request);
      return fixed;
    },
    async ({ scene, request }) => write(scene, await plan(scene, request))
  );

export const METHODS = Object.freeze({
  get_scene: getScene,
  get_scene_image: getSceneImage,
  create_walls: serialised("create_walls", onScene(checkWallRequest), createWalls),
  delete_walls: serialised("delete_walls", onScene(), deleteWalls),
  sync_walls: serialised("sync_walls", onScene(checkWallRequest), syncWalls),
  sync_lights: serialised("sync_lights", onScene(checkLightRequest), syncLights),
  sync_regions: plannedOnScene("sync_regions", planRegionSync, writeRegionSync),
  list_scenes: listScenes,
  ensure_scene: serialised("ensure_scene", checkEnsureSceneInput, ensureScene),
  list_actors: listActors,
  get_actor: getActor,
  get_schema: getSchema,
  place_tokens: serialised("place_tokens", preparePlacement, placeTokens),
  update_tokens: serialised("update_tokens", prepareUpdate, updateTokens),
  delete_tokens: serialised("delete_tokens", onScene(), deleteTokens),
  ensure_actor: planned("ensure_actor", planActor, ensureActor),
  delete_actors: planned("delete_actors", planActorDeletion, deleteActors),
  list_documents: listDocuments,
  get_document: getDocument,
  create_documents: planned("create_documents", planCreations, createDocuments),
  update_documents: planned("update_documents", planChanges, updateDocuments),
  delete_documents: planned("delete_documents", planDeletion, deleteDocuments)
});
