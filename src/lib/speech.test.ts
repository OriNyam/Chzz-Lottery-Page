import { afterEach, describe, expect, it, vi } from "vitest";
import { speakMessage } from "./speech";

afterEach(() => vi.unstubAllGlobals());

function setupSpeech() {
  const voices = [{ lang: "ko-KR" }] as SpeechSynthesisVoice[];
  let voicesChanged: () => void = () => {};
  const speech = {
    getVoices: vi.fn().mockReturnValueOnce([]).mockReturnValue(voices),
    addEventListener: vi.fn((_event, callback) => { voicesChanged = callback; }),
    removeEventListener: vi.fn(),
    cancel: vi.fn(),
    speak: vi.fn(),
  };
  vi.stubGlobal("window", { speechSynthesis: speech, setTimeout, clearTimeout });
  vi.stubGlobal("SpeechSynthesisUtterance", class {
    constructor(public text: string) {}
  });
  return { speech, resolveVoices: () => voicesChanged() };
}

describe("speech waiting for system voices", () => {
  it("does not speak if the popup closes while voices are loading", async () => {
    const { speech, resolveVoices } = setupSpeech();
    const controller = new AbortController();
    const pendingSpeech = speakMessage("팝업 메시지", controller.signal);
    controller.abort();
    resolveVoices();
    await pendingSpeech;
    expect(speech.speak).not.toHaveBeenCalled();
    expect(speech.removeEventListener).toHaveBeenCalledOnce();
  });

  it("keeps the existing speech behavior when no cancellation signal is provided", async () => {
    const { speech, resolveVoices } = setupSpeech();
    const pendingSpeech = speakMessage("기존 당첨자 메시지");
    resolveVoices();
    await pendingSpeech;
    expect(speech.speak).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "기존 당첨자 메시지" }));
  });
});
