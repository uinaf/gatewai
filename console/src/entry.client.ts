import "./styles.css";

import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { Router } from "effect/ui";
import { BrowserRouter, HtmlHydrate } from "effect/ui/html";

import { App } from "#/App";
import { AppRoute } from "#/routes";

const root = document.getElementById("app");
const state = document.getElementById("state")?.textContent;
if (!root || !state) throw new Error("the server-rendered page is missing #app or #state");

Layer.launch(
	HtmlHydrate.hydrate(App, Router.props(AppRoute), root, JSON.parse(state)).pipe(
		Layer.provide([
			BrowserRouter.layer({ routes: AppRoute, base: import.meta.env.BASE_URL, restore: false }),
			FetchHttpClient.layer,
		]),
	),
).pipe(Effect.runFork);
