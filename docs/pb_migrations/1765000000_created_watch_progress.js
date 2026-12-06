/// <reference path="../pb_data/types.d.ts" />
// Kitsune: per-user, per-episode watch progress (resume + watched tracking).
// Copy this file into your PocketBase `pb_migrations/` directory, or import
// docs/pb.json from the Admin UI (Settings > Import collections).
migrate(
  (app) => {
    const collection = new Collection({
      "id": "pbc_2847291034",
      "listRule": "@request.auth.id != \"\" && user = @request.auth.id",
      "viewRule": "@request.auth.id != \"\" && user = @request.auth.id",
      "createRule": "@request.auth.id != \"\" && @request.body.user = @request.auth.id",
      "updateRule": "@request.auth.id != \"\" && user = @request.auth.id && (@request.body.user:isset = false || @request.body.user = @request.auth.id)",
      "deleteRule": "@request.auth.id != \"\" && user = @request.auth.id",
      "name": "watch_progress",
      "type": "base",
      "fields": [
        {
          "autogeneratePattern": "[a-z0-9]{15}",
          "hidden": false,
          "id": "text3208210256",
          "max": 15,
          "min": 15,
          "name": "id",
          "pattern": "^[a-z0-9]+$",
          "presentable": false,
          "primaryKey": true,
          "required": true,
          "system": true,
          "type": "text"
        },
        {
          "cascadeDelete": true,
          "collectionId": "_pb_users_auth_",
          "hidden": false,
          "id": "relation2568094823",
          "maxSelect": 1,
          "minSelect": 0,
          "name": "user",
          "presentable": false,
          "required": true,
          "system": false,
          "type": "relation"
        },
        {
          "autogeneratePattern": "",
          "hidden": false,
          "id": "text3777489908",
          "max": 64,
          "min": 0,
          "name": "animeId",
          "pattern": "",
          "presentable": false,
          "primaryKey": false,
          "required": true,
          "system": false,
          "type": "text"
        },
        {
          "autogeneratePattern": "",
          "hidden": false,
          "id": "text2558420909",
          "max": 500,
          "min": 0,
          "name": "animeTitle",
          "pattern": "",
          "presentable": false,
          "primaryKey": false,
          "required": false,
          "system": false,
          "type": "text"
        },
        {
          "autogeneratePattern": "",
          "hidden": false,
          "id": "text1319871143",
          "max": 2000,
          "min": 0,
          "name": "poster",
          "pattern": "",
          "presentable": false,
          "primaryKey": false,
          "required": false,
          "system": false,
          "type": "text"
        },
        {
          "hidden": false,
          "id": "number2552465713",
          "max": null,
          "min": 0,
          "name": "episodeNumber",
          "onlyInt": false,
          "presentable": false,
          "required": true,
          "system": false,
          "type": "number"
        },
        {
          "autogeneratePattern": "",
          "hidden": false,
          "id": "text2040441111",
          "max": 2000,
          "min": 0,
          "name": "episodeId",
          "pattern": "",
          "presentable": false,
          "primaryKey": false,
          "required": false,
          "system": false,
          "type": "text"
        },
        {
          "autogeneratePattern": "",
          "hidden": false,
          "id": "text4042153445",
          "max": 16,
          "min": 0,
          "name": "category",
          "pattern": "",
          "presentable": false,
          "primaryKey": false,
          "required": false,
          "system": false,
          "type": "text"
        },
        {
          "hidden": false,
          "id": "number3348188126",
          "max": null,
          "min": 0,
          "name": "current",
          "onlyInt": false,
          "presentable": false,
          "required": false,
          "system": false,
          "type": "number"
        },
        {
          "hidden": false,
          "id": "number1895679204",
          "max": null,
          "min": 0,
          "name": "duration",
          "onlyInt": false,
          "presentable": false,
          "required": false,
          "system": false,
          "type": "number"
        },
        {
          "hidden": false,
          "id": "bool101522171",
          "name": "completed",
          "presentable": false,
          "required": false,
          "system": false,
          "type": "bool"
        },
        {
          "hidden": false,
          "id": "autodate2990389176",
          "name": "created",
          "onCreate": true,
          "onUpdate": false,
          "presentable": false,
          "system": false,
          "type": "autodate"
        },
        {
          "hidden": false,
          "id": "autodate3332085495",
          "name": "updated",
          "onCreate": true,
          "onUpdate": true,
          "presentable": false,
          "system": false,
          "type": "autodate"
        }
      ],
      "indexes": [
        "CREATE UNIQUE INDEX `idx_watch_progress_user_anime_ep` ON `watch_progress` (`user`, `animeId`, `episodeNumber`)",
        "CREATE INDEX `idx_watch_progress_user_updated` ON `watch_progress` (`user`, `updated`)"
      ],
      "system": false
    });
    return app.save(collection);
  },
  (app) => {
    const collection = app.findCollectionByNameOrId("watch_progress");
    return app.delete(collection);
  },
);
