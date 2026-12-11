import { handleClick, handleFill, handleNav, handlePress, handleScroll } from "./commands-act.js";
import { handleOpen, handleRead, handleScreenshot, handleSnapshot, handleTabs, handleWait } from "./commands-read.js";

/** Dispatches one bridge command to its handler. */
export async function executeCommand(op, args) {
  const input = args && typeof args === "object" ? args : {};
  switch (op) {
    case "tabs":
      return handleTabs();
    case "open":
      return handleOpen(input);
    case "read":
      return handleRead(input);
    case "snapshot":
      return handleSnapshot(input);
    case "click":
      return handleClick(input);
    case "fill":
      return handleFill(input);
    case "press":
      return handlePress(input);
    case "scroll":
      return handleScroll(input);
    case "back":
    case "forward":
    case "reload":
      return handleNav(op, input);
    case "screenshot":
      return handleScreenshot(input);
    case "wait":
      return handleWait(input);
    default:
      throw new Error(`Unknown command "${String(op)}".`);
  }
}
