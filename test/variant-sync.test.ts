import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { MANAGED, only, refused, restoreGlobals, setUp, viaTool } from "./token-world.ts";

afterEach(restoreGlobals);

const table = "foundry-my-modules";
const variant = { variant: "Nacht" };
const masked = { ...variant, gmHidden: false };

function withVariants() {
  const world = setUp();
  Object.assign((globalThis as any).game, { modules: new Map([[table, { api: { getVariants() {} } }]]) });
  return world;
}

describe("Table Tools masks inactive tokens", () => {
  for (const saved of [{ gmHidden: false }, { releaseHidden: false }, { restore: { hidden: false } }]) {
    it(`changes the hidden choice even under an existing mask (${Object.keys(saved)[0]})`, async () => {
      const { world, scene, goblin } = withVariants();
      const token = world.addToken(scene, {
        actorId: goblin.id,
        hidden: true,
        flags: { [table]: { ...variant, ...saved } }
      });
      const args = { sceneId: scene.id, tokens: [{ id: token.id, hidden: true }] };
      const result = await viaTool("update_tokens", args);
      assert.deepEqual(result.tokens[0].changed, ["hidden"]);
      assert.equal(token._source.flags[table].gmHidden, true);
      assert.equal(token.hidden, true);
      assert.deepEqual((await viaTool("update_tokens", args)).tokens[0].changed, []);
      assert.equal(world.log.tokenUpdates.length, 1);
    });
  }

  it("reports placement against the GM choice and round trips editable data without adopting the mask", async () => {
    const { world, scene, goblin } = withVariants();
    world.control.filterTokenData = (data) => {
      data.flags[table].gmHidden = data.hidden;
      data.hidden = true;
    };
    const placed = await viaTool("place_tokens", {
      sceneId: scene.id,
      tokens: [{ actor: goblin.id, at: [50, 50], hidden: false, flags: { [table]: variant } }]
    });
    assert.equal(placed.tokens[0].unapplied, undefined);
    const read = await viaTool("get_scene", { sceneId: scene.id, tokens: [only(scene).id] });
    assert.equal(read.tokens[0].hidden, true);
    assert.equal(read.tokenData[0].hidden, false);
    await viaTool("update_tokens", { sceneId: scene.id, tokens: read.tokenData });
    assert.equal(world.log.tokenUpdates.length, 0);
    assert.equal(only(scene)._source.hidden, true);
    read.tokenData[0].hidden = true;
    const updated = await viaTool("update_tokens", { sceneId: scene.id, tokens: read.tokenData });
    assert.deepEqual(updated.tokens[0].changed, ["hidden"]);
    assert.equal(updated.tokens[0].unapplied, undefined);
    assert.equal(only(scene)._source.flags[table].gmHidden, true);
  });

  it("keeps a token masked on reveal and reports a hook veto as unapplied", async () => {
    const { world, scene, goblin } = withVariants();
    const token = world.addToken(scene, {
      actorId: goblin.id,
      hidden: true,
      flags: { [table]: { ...variant, gmHidden: true } }
    });
    const args = { sceneId: scene.id, tokens: [{ id: token.id, hidden: false }] };
    world.control.filterTokenChanges = (changes) => {
      delete changes.flags;
      delete changes.hidden;
    };
    const refusedUpdate = await viaTool("update_tokens", args);
    assert.deepEqual(refusedUpdate.tokens[0].unapplied, ["hidden"]);
    world.control.filterTokenChanges = (changes) => {
      delete changes.hidden;
    };
    const revealed = await viaTool("update_tokens", args);
    assert.deepEqual(revealed.tokens[0].changed, ["hidden"]);
    assert.equal(revealed.tokens[0].unapplied, undefined);
    assert.equal(token.hidden, true);
    assert.equal(token._source.flags[table].gmHidden, false);
  });

  it("uses physical visibility if Table Tools is disabled", async () => {
    const { world, scene, goblin } = setUp();
    const token = world.addToken(scene, { actorId: goblin.id, hidden: true, flags: { [table]: masked } });
    const read = await viaTool("get_scene", { sceneId: scene.id, tokens: [token.id] });
    assert.equal(read.tokenData[0].hidden, true);
  });
});

it("refuses a lossy light round trip before creating or deleting anything", async () => {
  const { world, scene } = setUp();
  const light = world.addLight(scene, {
    x: 400,
    y: 400,
    hidden: true,
    flags: { ...MANAGED, [table]: { ...variant, restore: { hidden: false } } }
  });
  const { lights } = await viaTool("get_scene", { sceneId: scene.id });
  await assert.rejects(
    viaTool("sync_lights", { sceneId: scene.id, lights }),
    refused("invalid_params", new RegExp(light.id))
  );
  assert.deepEqual([world.log.lightCreates, world.log.lightDeletes], [0, 0]);
  assert.ok(scene.lights.has(light.id));
});

for (const tool of ["sync_lights", "sync_walls"] as const) {
  const one =
    tool === "sync_lights"
      ? { lights: [{ at: [50, 50], dim: 20 }] }
      : {
          paths: [
            {
              points: [
                [0, 0],
                [10, 10]
              ]
            }
          ]
        };
  it(`${tool} rolls back new documents if none of the originals can be removed`, async () => {
    const { scene } = setUp();
    const args = { sceneId: scene.id, ...one };
    const {
      ids: [original]
    } = await viaTool(tool, args);
    const remove = scene.deleteEmbeddedDocuments.bind(scene);
    scene.deleteEmbeddedDocuments = (name: string, ids: string[]) =>
      remove(
        name,
        ids.filter((id) => id !== original)
      );
    await assert.rejects(viaTool(tool, args), refused("foundry_error", new RegExp(original)));
    assert.deepEqual([...scene[tool === "sync_lights" ? "lights" : "walls"].keys()], [original]);
  });
}

it("leaves replacements in place and names surviving originals after a partial deletion", async () => {
  const { scene } = setUp();
  const torch = { at: [50, 50], dim: 20 };
  const args = { sceneId: scene.id, lights: [torch, { at: [150, 50], dim: 10 }] };
  const {
    ids: [removed, kept]
  } = await viaTool("sync_lights", args);
  const remove = scene.deleteEmbeddedDocuments.bind(scene);
  scene.deleteEmbeddedDocuments = (name: string, ids: string[]) =>
    remove(
      name,
      ids.filter((id) => id !== kept)
    );
  await assert.rejects(viaTool("sync_lights", args), refused("foundry_error", new RegExp(`deleted 1 of 2.*${kept}`)));
  assert.equal(scene.lights.has(removed), false);
  assert.equal(scene.lights.has(kept), true);
  assert.equal(scene.lights.size, 3);
  scene.deleteEmbeddedDocuments = remove;
  await viaTool("sync_lights", args);
  assert.equal(scene.lights.size, 2);
});

it("protects only managed variant walls in the set being synced", async () => {
  const { world, scene } = setUp();
  const wall = world.addWall(scene, { levels: ["upper"], flags: { ...MANAGED, [table]: variant } });
  const args = { sceneId: scene.id, paths: [] };
  await viaTool("sync_walls", args);
  await assert.rejects(
    viaTool("sync_walls", { ...args, levels: ["upper"] }),
    refused("invalid_params", new RegExp(wall.id))
  );
  assert.ok(scene.walls.has(wall.id));
});
