/**
 * iframe app entry (SPEC §8). Served at `${APP_URL}/w?key=pk_...` inside the
 * loader's iframe; mounts the Preact chat UI. All chat logic stays here so the
 * host page is never touched.
 */
import { render } from "preact";
import { App } from "./App";
import "./styles.css";

const root = document.getElementById("chaty-app");
if (root) {
  render(<App />, root);
}
