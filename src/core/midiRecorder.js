/**
 * Create the MIDI recorder namespace used by litePlay.
 *
 * The clock and tempo accessors are injected so this module does not import
 * litePlay.js, which would create a circular dependency.
 */
export function createMidiRecorder({ audioClock, getBpm }) {
  return {
    recording: false,
    _events: [],
    _tempoEvents: [],
    _clockRef: 0,
    _stopClockRef: 0,

    start() {
      this._events = [];
      this._tempoEvents = [];
      this._clockRef = audioClock();
      this.recording = true;
      this._logTempo(getBpm());
      console.log("MIDI recording started.");
    },

    stop() {
      this.recording = false;
      this._stopClockRef = audioClock();
      console.log(
        `MIDI recording stopped. Captured ${this._events.length} event(s).`,
      );
      return this._events;
    },

    _log(evt) {
      this._events.push(evt);
    },

    _logTempo(bpm) {
      if (!this.recording) return;
      this._tempoEvents.push({
        bpm,
        startSec: Math.max(0, audioClock() - this._clockRef),
      });
    },

    // Build an SMF Type-1 binary and trigger a browser download. @param
    // {string} [filename]  - optional override for the downloaded filename
    buildAndDownload(filename) {
      const ppq = 480; // ticks per quarter note

      // Use recorded tempo events, or fall back to current BPM
      const tempoMap =
        this._tempoEvents.length > 0
          ? this._tempoEvents
          : [{ bpm: getBpm(), startSec: 0 }];

      // Helper: write a variable-length quantity
      function writeVlq(val) {
        const bytes = [];
        bytes.push(val & 0x7f);
        val >>= 7;
        while (val > 0) {
          bytes.unshift((val & 0x7f) | 0x80);
          val >>= 7;
        }
        return bytes;
      }

      // Helper: big-endian 32-bit word
      function be32(n) {
        return [(n >> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
      }

      // Helper: big-endian 16-bit word
      function be16(n) {
        return [(n >> 8) & 0xff, n & 0xff];
      }

      // Convert seconds to MIDI ticks using the piecewise tempo map
      function toTicks(sec) {
        let ticks = 0;
        for (let i = 0; i < tempoMap.length; i++) {
          const segStart = tempoMap[i].startSec;
          const segBpm = tempoMap[i].bpm;
          const segEnd =
            i + 1 < tempoMap.length ? tempoMap[i + 1].startSec : Infinity;
          if (sec <= segStart) break;
          const dt = Math.min(sec, segEnd) - segStart;
          ticks += (dt * segBpm * ppq) / 60;
          if (sec <= segEnd) break;
        }
        return Math.round(ticks);
      }

      // Build a single MIDI track chunk from an array of absolute-tick events
      // Each event: { tick, data[] }
      function buildTrack(absEvents) {
        // Sort by tick
        absEvents.sort((a, b) => a.tick - b.tick);

        // Convert to delta-time events
        let prevTick = 0;
        const trackBytes = [];
        for (const ev of absEvents) {
          const delta = ev.tick - prevTick;
          prevTick = ev.tick;
          trackBytes.push(...writeVlq(delta), ...ev.data);
        }
        // End-of-track meta event
        trackBytes.push(0x00, 0xff, 0x2f, 0x00);

        return [
          0x4d,
          0x54,
          0x72,
          0x6b, // "MTrk"
          ...be32(trackBytes.length),
          ...trackBytes,
        ];
      }

      // Preprocess events (match Note On / Note Off)
      // activeNotes stores a queue (array) per channel_pitch key so that the
      // same note can be triggered multiple times while already sounding.
      // Each Note Off is matched to the earliest pending Note On (FIFO)
      const processedNotes = [];
      const activeNotes = new Map(); // channel_pitch -> onEvent[]
      const stopTimeSec = this._stopClockRef - this._clockRef;

      for (const evt of this._events) {
        if (evt.type === "note") {
          processedNotes.push(evt);
        } else if (evt.type === "on") {
          const key = `${evt.channel}_${evt.pitch}`;
          if (!activeNotes.has(key)) activeNotes.set(key, []);
          activeNotes.get(key).push(evt);
        } else if (evt.type === "off") {
          const key = `${evt.channel}_${evt.pitch}`;
          const queue = activeNotes.get(key);
          if (queue && queue.length > 0) {
            const onEvt = queue.shift(); // FIFO: oldest note first
            if (queue.length === 0) activeNotes.delete(key);
            const durSec = evt.startSec - onEvt.startSec;
            if (durSec > 0) {
              processedNotes.push({
                pitch: onEvt.pitch,
                velocity: onEvt.velocity,
                channel: onEvt.channel,
                program: onEvt.program,
                isDrums: onEvt.isDrums,
                startSec: onEvt.startSec,
                durSec: durSec,
              });
            }
          }
        }
      }

      // Truncate any hanging notes to the stop time
      for (const queue of activeNotes.values()) {
        for (const onEvt of queue) {
          const durSec = stopTimeSec - onEvt.startSec;
          if (durSec > 0) {
            processedNotes.push({
              pitch: onEvt.pitch,
              velocity: onEvt.velocity,
              channel: onEvt.channel,
              program: onEvt.program,
              isDrums: onEvt.isDrums,
              startSec: onEvt.startSec,
              durSec: durSec,
            });
          }
        }
      }

      // Tempo track (track 0)
      const tempoTrackEvents = tempoMap.map((t) => {
        const us = Math.round(60_000_000 / t.bpm);
        return {
          tick: toTicks(t.startSec),
          data: [
            0xff,
            0x51,
            0x03,
            (us >> 16) & 0xff,
            (us >> 8) & 0xff,
            us & 0xff,
          ],
        };
      });
      const tempoTrack = buildTrack(tempoTrackEvents);

      // Group events by channel
      const channelMap = new Map(); // channel → { program, isDrums, events[] }
      for (const evt of processedNotes) {
        if (!channelMap.has(evt.channel)) {
          channelMap.set(evt.channel, {
            program: evt.program,
            isDrums: evt.isDrums,
            events: [],
          });
        }
        channelMap.get(evt.channel).events.push(evt);
      }

      // Build one MIDI track per channel
      // Standard MIDI channels are 0-15. Drums go on channel 9 (GM convention).
      // We'll remap litePlay channels (which start at 16) to 0-15 sequentially.
      const channelKeys = [...channelMap.keys()].sort((a, b) => a - b);
      const channelRemap = new Map();
      let midiChnCounter = 0;
      for (const lpc of channelKeys) {
        const info = channelMap.get(lpc);
        let midiChn;
        if (info.isDrums) {
          midiChn = 9; // GM drums channel
        } else {
          // Skip channel 9 for non-drum instruments
          if (midiChnCounter === 9) midiChnCounter++;
          midiChn = midiChnCounter % 16;
          midiChnCounter++;
        }
        channelRemap.set(lpc, midiChn);
      }

      const instrumentTracks = [];
      for (const lpc of channelKeys) {
        const info = channelMap.get(lpc);
        const midiChn = channelRemap.get(lpc);
        const absEvts = [];

        // Program Change at tick 0
        const pgm = info.isDrums ? 0 : info.program & 0x7f;
        absEvts.push({
          tick: 0,
          data: [0xc0 | midiChn, pgm],
        });

        for (const n of info.events) {
          const onTick = toTicks(n.startSec);
          const offTick = toTicks(n.startSec + n.durSec);

          absEvts.push({
            tick: onTick,
            data: [0x90 | midiChn, n.pitch, n.velocity],
          });
          absEvts.push({
            tick: offTick,
            data: [0x80 | midiChn, n.pitch, 0],
          });
        }

        instrumentTracks.push(buildTrack(absEvts));
      }

      // Assemble SMF header
      const numTracks = 1 + instrumentTracks.length; // tempo + instrument tracks
      const header = [
        0x4d,
        0x54,
        0x68,
        0x64, // "MThd"
        ...be32(6), // header chunk length (always 6)
        ...be16(1), // format 1 (multi-track)
        ...be16(numTracks),
        ...be16(ppq), // ticks per quarter note
      ];

      // Flatten everything into one Uint8Array
      const all = [...header, ...tempoTrack, ...instrumentTracks.flat()];
      const blob = new Blob([new Uint8Array(all)], { type: "audio/midi" });
      const url = URL.createObjectURL(blob);

      const now = new Date();
      const dt = `${now.getFullYear()}_${now.getMonth() + 1}_${now.getDate()}_${now.getHours()}-${now.getMinutes()}`;
      const a = document.createElement("a");
      a.href = url;
      a.download = filename ?? `litePlay_${dt}.mid`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      console.log(`MIDI file downloaded: ${a.download}`);
    },
  };
}
