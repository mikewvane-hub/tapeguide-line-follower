(function (root) {
  'use strict';

  // =========================================================================
  // Constants & Default Configuration
  // =========================================================================

  const STORAGE_KEY = 'tapeguide_calibration_v2';
  const PROC_WIDTH = 480;
  const TARGET_FPS = 30;
  const FRAME_INTERVAL_MS = 1000 / TARGET_FPS;
  const MAX_GAP_PX = 2;
  const LOST_LINE_MS = 250;
  const TURN_SPEECH_THROTTLE_MS = 1200;
  const TURN_MIN_HOLD_MS = 350;
  const TURN_LOST_TIMEOUT_MS = 1800;

  const DEFAULT_CALIBRATION = {
    tape: {
      r: 182,
      g: 166,
      b: 140,
      lum: 0.299 * 182 + 0.587 * 166 + 0.114 * 140,
      warmth: 182 - 140,
    },
    carpet: {
      r: 102,
      g: 104,
      b: 108,
      lum: 0.299 * 102 + 0.587 * 104 + 0.114 * 108,
      warmth: 102 - 108,
    },
  };

  // =========================================================================
  // Pure Vision & Navigation State Machine (Node-testable, zero allocations)
  // =========================================================================

  function clamp(val, min, max) {
    return val < min ? min : val > max ? max : val;
  }

  function computeRoiRects(W, H) {
    return {
      ignoreTopY: Math.floor(H * 0.15),
      ignoreBottomY: Math.ceil(H * 0.70),
      bandY0: Math.floor(H * 0.15),
      bandY1: Math.ceil(H * 0.70),
      topStrip: {
        x0: Math.floor(W * 0.10),
        x1: Math.ceil(W * 0.90),
        y0: Math.floor(H * 0.15),
        y1: Math.floor(H * 0.22),
      },
      far: {
        x0: Math.floor(W * 0.10),
        x1: Math.ceil(W * 0.90),
        y0: Math.floor(H * 0.22),
        y1: Math.floor(H * 0.36),
      },
      near: {
        x0: Math.floor(W * 0.10),
        x1: Math.ceil(W * 0.90),
        y0: Math.floor(H * 0.52),
        y1: Math.floor(H * 0.66),
      },
      leftWing: {
        x0: 0,
        x1: Math.floor(W * 0.25),
        y0: Math.floor(H * 0.25),
        y1: Math.floor(H * 0.60),
      },
      rightWing: {
        x0: Math.floor(W * 0.75),
        x1: W,
        y0: Math.floor(H * 0.25),
        y1: Math.floor(H * 0.60),
      },
    };
  }

  function computePatchStats(rgba, pixelCount) {
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let i = 0; i < pixelCount; i++) {
      const idx = i * 4;
      sumR += rgba[idx];
      sumG += rgba[idx + 1];
      sumB += rgba[idx + 2];
    }
    const r = sumR / pixelCount;
    const g = sumG / pixelCount;
    const b = sumB / pixelCount;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const warmth = r - b;
    return { r, g, b, lum, warmth };
  }

  function computeThresholds(calibration, sensitivity) {
    const midpointWarmth = (calibration.tape.warmth + calibration.carpet.warmth) * 0.5;
    // Sensitivity 50 -> exact midpoint (clamped >= 12); lower sensitivity tightens both warmth and luminance
    const warmthOffset = (50 - sensitivity) * 0.45;
    const warmthThresh = Math.max(12, midpointWarmth + warmthOffset);

    let lumThresh;
    let shadowTolerance;
    if (sensitivity >= 50) {
      shadowTolerance = 10 + (sensitivity - 50) * 0.45;
      lumThresh = Math.max(0, calibration.carpet.lum - shadowTolerance);
    } else {
      const tighten = (50 - sensitivity) / 50; // 0..1
      shadowTolerance = 10 * (1 - tighten);
      const lumMid = Math.max(calibration.carpet.lum, (calibration.tape.lum + calibration.carpet.lum) * 0.5);
      lumThresh = Math.max(0, calibration.carpet.lum - shadowTolerance + tighten * Math.max(0, lumMid - calibration.carpet.lum));
    }

    return { warmthThresh, lumThresh, shadowTolerance };
  }

  function classifyBand(rgba, W, bandY0, bandY1, thresholds, maskOut) {
    const { warmthThresh, lumThresh } = thresholds;
    const totalPixels = W * (bandY1 - bandY0);
    for (let i = 0; i < totalPixels; i++) {
      const p = i * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const warmth = r - b;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      maskOut[i] = warmth >= warmthThresh && lum > lumThresh ? 1 : 0;
    }
  }

  function findRunsInRow(mask, W, bandY0, y, x0, x1, minWidth) {
    const runs = [];
    const rowBase = (y - bandY0) * W;
    let inRun = false;
    let runStart = 0;
    let lastTapeX = 0;
    let tapeCount = 0;
    let gap = 0;

    for (let x = x0; x < x1; x++) {
      if (mask[rowBase + x] === 1) {
        if (!inRun) {
          inRun = true;
          runStart = x;
          lastTapeX = x;
          tapeCount = 1;
          gap = 0;
        } else {
          lastTapeX = x;
          tapeCount++;
          gap = 0;
        }
      } else if (inRun) {
        gap++;
        if (gap > MAX_GAP_PX) {
          const width = lastTapeX - runStart + 1;
          if (width >= minWidth && tapeCount >= width * 0.5) {
            runs.push({
              y,
              startX: runStart,
              endX: lastTapeX,
              width,
              tapeCount,
              centerX: (runStart + lastTapeX) * 0.5,
            });
          }
          inRun = false;
        }
      }
    }

    if (inRun) {
      const width = lastTapeX - runStart + 1;
      if (width >= minWidth && tapeCount >= width * 0.5) {
        runs.push({
          y,
          startX: runStart,
          endX: lastTapeX,
          width,
          tapeCount,
          centerX: (runStart + lastTapeX) * 0.5,
        });
      }
    }

    return runs;
  }

  function analyzeRoiRuns(mask, W, bandY0, rect, minWidth, minBranchRows = 3) {
    const allRowRuns = [];
    const allBranches = [];
    const activeBranches = [];
    const maxRowJump = 5;
    const maxCenterJump = Math.max(20, minWidth * 1.6);

    // Scan bottom-to-top so separated legs closer to the camera form independent branches
    for (let y = rect.y1 - 1; y >= rect.y0; y--) {
      const rowRuns = findRunsInRow(mask, W, bandY0, y, rect.x0, rect.x1, minWidth);
      if (rowRuns.length === 0) continue;

      for (let i = 0; i < rowRuns.length; i++) {
        allRowRuns.push(rowRuns[i]);
      }

      // Prune stale active branches
      for (let b = activeBranches.length - 1; b >= 0; b--) {
        if (activeBranches[b].lastY - y > maxRowJump) {
          activeBranches.splice(b, 1);
        }
      }

      // Build greedy 1-to-1 candidate matches between this row's runs and active branches
      const pairs = [];
      for (let rIdx = 0; rIdx < rowRuns.length; rIdx++) {
        const run = rowRuns[rIdx];
        for (let bIdx = 0; bIdx < activeBranches.length; bIdx++) {
          const br = activeBranches[bIdx];
          const dist = Math.abs(run.centerX - br.lastCenterX);
          const overlaps =
            run.startX <= br.lastEndX + 4 && run.endX >= br.lastStartX - 4;
          if (dist <= maxCenterJump || overlaps) {
            pairs.push({ rIdx, bIdx, dist });
          }
        }
      }

      pairs.sort((a, b) => a.dist - b.dist);

      const usedRun = new Array(rowRuns.length).fill(false);
      const usedBranch = new Array(activeBranches.length).fill(false);

      for (let p = 0; p < pairs.length; p++) {
        const { rIdx, bIdx } = pairs[p];
        if (usedRun[rIdx] || usedBranch[bIdx]) continue;
        usedRun[rIdx] = true;
        usedBranch[bIdx] = true;

        const run = rowRuns[rIdx];
        const br = activeBranches[bIdx];
        br.lastY = y;
        br.lastCenterX = run.centerX;
        br.lastStartX = run.startX;
        br.lastEndX = run.endX;
        br.sumCenterX += run.centerX;
        br.sumWidth += run.width;
        if (run.width > br.maxWidth) br.maxWidth = run.width;
        if (run.startX < br.minStartX) br.minStartX = run.startX;
        if (run.endX > br.maxEndX) br.maxEndX = run.endX;
        br.rowCount++;
        br.segments.push(run);
      }

      for (let rIdx = 0; rIdx < rowRuns.length; rIdx++) {
        if (usedRun[rIdx]) continue;
        const run = rowRuns[rIdx];
        const br = {
          lastY: y,
          lastCenterX: run.centerX,
          lastStartX: run.startX,
          lastEndX: run.endX,
          sumCenterX: run.centerX,
          sumWidth: run.width,
          maxWidth: run.width,
          minStartX: run.startX,
          maxEndX: run.endX,
          rowCount: 1,
          segments: [run],
        };
        allBranches.push(br);
        activeBranches.push(br);
      }
    }

    const halfW = W * 0.5;
    const branches = [];
    for (let i = 0; i < allBranches.length; i++) {
      const br = allBranches[i];
      if (br.rowCount < minBranchRows) continue;
      const meanCenterX = br.sumCenterX / br.rowCount;
      const meanWidth = br.sumWidth / br.rowCount;
      branches.push({
        meanCenterX,
        meanWidth,
        maxWidth: br.maxWidth,
        minStartX: br.minStartX,
        maxEndX: br.maxEndX,
        rowCount: br.rowCount,
        normX: clamp((meanCenterX - halfW) / halfW, -1, 1),
        segments: br.segments,
      });
    }

    branches.sort((a, b) => b.rowCount - a.rowCount);
    return { branches, rowRuns: allRowRuns };
  }

  function countWingPixels(mask, W, bandY0, rect, minWidth) {
    const antiSpeckleWidth = Math.min(minWidth, 6);
    let total = 0;
    for (let y = rect.y0; y < rect.y1; y++) {
      const runs = findRunsInRow(mask, W, bandY0, y, rect.x0, rect.x1, antiSpeckleWidth);
      for (let i = 0; i < runs.length; i++) {
        total += runs[i].tapeCount;
      }
    }
    return total;
  }

  function checkTopStripHasTape(mask, W, bandY0, topStrip, minWidth) {
    let validRows = 0;
    const stripHeight = Math.max(1, topStrip.y1 - topStrip.y0);
    const minRequiredRows = Math.max(3, Math.floor(stripHeight * 0.2));
    for (let y = topStrip.y0; y < topStrip.y1; y++) {
      const runs = findRunsInRow(mask, W, bandY0, y, topStrip.x0, topStrip.x1, minWidth);
      if (runs.length > 0) {
        validRows++;
        if (validRows >= minRequiredRows) {
          return true;
        }
      }
    }
    return false;
  }

  function hasTrackedUpperNearStem(trackedNear, rois, H, W) {
    if (!trackedNear || !trackedNear.segments) return false;
    const upperY1 = Math.floor(H * 0.60);
    const upperH = Math.max(1, upperY1 - rois.near.y0);
    const minStemRows = Math.max(4, Math.floor(upperH * 0.3));
    const maxStemW = W * 0.22;
    let stemRows = 0;

    for (let i = 0; i < trackedNear.segments.length; i++) {
      const seg = trackedNear.segments[i];
      if (seg.y < upperY1 && seg.width <= maxStemW) {
        stemRows++;
        if (stemRows >= minStemRows) return true;
      }
    }
    return false;
  }

  function analyzeNearBend(trackedNear, rois, W) {
    if (!trackedNear || !trackedNear.segments || trackedNear.segments.length < 8) {
      return { dir: null, botNormX: trackedNear ? trackedNear.normX : 0 };
    }
    const nearH = rois.near.y1 - rois.near.y0;
    const topCutoffY = rois.near.y0 + Math.floor(nearH * 0.42);
    const botCutoffY = rois.near.y1 - Math.floor(nearH * 0.42);

    let topSumX = 0;
    let topCount = 0;
    let botSumX = 0;
    let botCount = 0;

    for (let i = 0; i < trackedNear.segments.length; i++) {
      const seg = trackedNear.segments[i];
      if (seg.y <= topCutoffY) {
        topSumX += seg.centerX;
        topCount++;
      } else if (seg.y >= botCutoffY) {
        botSumX += seg.centerX;
        botCount++;
      }
    }

    const halfW = W * 0.5;
    if (topCount < 3 || botCount < 3) {
      return { dir: null, botNormX: trackedNear.normX };
    }
    const topMeanX = topSumX / topCount;
    const botMeanX = botSumX / botCount;
    const botNormX = clamp((botMeanX - halfW) / halfW, -1, 1);
    const deltaX = topMeanX - botMeanX;
    const minBendPx = Math.max(13, Math.round(nearH * 0.115));

    let dir = null;
    if (deltaX <= -minBendPx) dir = 'STOP_TURN_45_LEFT';
    else if (deltaX >= minBendPx) dir = 'STOP_TURN_45_RIGHT';
    return { dir, botNormX };
  }

  function createTrackerState(now = 0) {
    return {
      mode: 'FOLLOW',
      prevNearX: null,
      lastNearSeenMs: now,
      lastAnyTapeMs: now,
      lastFarNormX: null,
      wingHistory: [],
      turnApexStreak: 0,
      turnVStreak: 0,
      turnArrivalStreak: 0,
      turnEnteredMs: 0,
      turnAlignedStreak: 0,
      armedTurn: null,
      armedTurnMs: 0,
      straightCancelStreak: 0,
      last45TurnDir: null,
      isBack45Turn: false,
    };
  }

  function selectNearBranch(nearBranches, prevNearX, W) {
    if (nearBranches.length === 0) return null;
    if (prevNearX !== null) {
      let best = nearBranches[0];
      let bestDist = Math.abs(best.meanCenterX - prevNearX);
      for (let i = 1; i < nearBranches.length; i++) {
        const d = Math.abs(nearBranches[i].meanCenterX - prevNearX);
        if (d < bestDist) {
          bestDist = d;
          best = nearBranches[i];
        }
      }
      return best;
    }

    // No prior tracked X: pick strongest branch, tie-broken by closest to center
    const halfW = W * 0.5;
    let best = nearBranches[0];
    for (let i = 1; i < nearBranches.length; i++) {
      const cand = nearBranches[i];
      if (
        cand.rowCount > best.rowCount + 3 ||
        (Math.abs(cand.rowCount - best.rowCount) <= 3 &&
          Math.abs(cand.meanCenterX - halfW) < Math.abs(best.meanCenterX - halfW))
      ) {
        best = cand;
      }
    }
    return best;
  }

  function findSecondVTurnBranch(farBranches, primaryFar, farMinWidth, farRect) {
    const minEdgeGap = Math.max(10, farMinWidth * 1.2);
    const minLegRows = Math.max(8, Math.floor((farRect.y1 - farRect.y0) * 0.22));
    let bestSecond = null;
    for (let i = 0; i < farBranches.length; i++) {
      const cand = farBranches[i];
      if (cand === primaryFar || cand.rowCount < minLegRows) continue;
      if (cand.meanWidth >= (farRect.x1 - farRect.x0) * 0.35) continue;
      const centerDist = Math.abs(cand.meanCenterX - primaryFar.meanCenterX);
      const edgeGap = centerDist - (cand.meanWidth + primaryFar.meanWidth) * 0.5;
      if (edgeGap >= minEdgeGap) {
        if (!bestSecond || cand.rowCount > bestSecond.rowCount) {
          bestSecond = cand;
        }
      }
    }
    return bestSecond;
  }

  function analyzeFrame(rgba, W, H, params, state, now) {
    const { calibration, sensitivity, minWidth, audioActive } = params;
    const rois = computeRoiRects(W, H);
    const thresholds = computeThresholds(calibration, sensitivity);
    const bandHeight = rois.bandY1 - rois.bandY0;

    if (!state._mask || state._mask.length !== W * bandHeight) {
      state._mask = new Uint8Array(W * bandHeight);
    }
    const mask = state._mask;

    classifyBand(rgba, W, rois.bandY0, rois.bandY1, thresholds, mask);

    // Perspective scaling: tape in FAR (22-36%) and TOP STRIP (15-22%) is ~2-2.5x narrower in px than NEAR (52-66%)
    const farMinWidth = Math.max(5, Math.round(minWidth * 0.5));
    const topMinWidth = Math.max(4, Math.round(minWidth * 0.4));
    const nearMinRows = Math.max(5, Math.floor((rois.near.y1 - rois.near.y0) * 0.1));
    const farMinRows = Math.max(6, Math.floor((rois.far.y1 - rois.far.y0) * 0.16));

    const nearData = analyzeRoiRuns(mask, W, rois.bandY0, rois.near, minWidth, nearMinRows);
    const farData = analyzeRoiRuns(mask, W, rois.bandY0, rois.far, farMinWidth, farMinRows);
    const leftWingCount = countWingPixels(mask, W, rois.bandY0, rois.leftWing, minWidth);
    const rightWingCount = countWingPixels(mask, W, rois.bandY0, rois.rightWing, minWidth);
    const topStripHasTape = checkTopStripHasTape(
      mask,
      W,
      rois.bandY0,
      rois.topStrip,
      topMinWidth
    );

    const nearBranches = nearData.branches;
    const farBranches = farData.branches;

    if (
      nearBranches.length > 0 ||
      farBranches.length > 0 ||
      leftWingCount >= 15 ||
      rightWingCount >= 15
    ) {
      state.lastAnyTapeMs = now;
    }

    // Update short 320ms wing history for fast corner passages
    state.wingHistory.push({ t: now, left: leftWingCount, right: rightWingCount });
    while (state.wingHistory.length > 0 && now - state.wingHistory[0].t > 320) {
      state.wingHistory.shift();
    }
    let peakLeftWing = leftWingCount;
    let peakRightWing = rightWingCount;
    for (let i = 0; i < state.wingHistory.length; i++) {
      if (state.wingHistory[i].left > peakLeftWing) peakLeftWing = state.wingHistory[i].left;
      if (state.wingHistory[i].right > peakRightWing) peakRightWing = state.wingHistory[i].right;
    }

    const halfW = W * 0.5;
    let trackedNear = selectNearBranch(nearBranches, state.prevNearX, W);

    // Use normal-width stem rows in NEAR so a horizontal 90-degree arm cannot pull refX sideways
    let refX = state.prevNearX !== null ? state.prevNearX : halfW;
    if (trackedNear) {
      let stemSum = 0;
      let stemRows = 0;
      const maxStemW = W * 0.22;
      for (let i = 0; i < trackedNear.segments.length; i++) {
        const seg = trackedNear.segments[i];
        if (seg.width <= maxStemW) {
          stemSum += seg.centerX;
          stemRows++;
        }
      }
      if (stemRows >= 3) {
        refX = stemSum / stemRows;
      } else if (state.prevNearX === null) {
        refX = trackedNear.meanCenterX;
      }
    }

    const buildOutput = (overrideTracked = trackedNear) => {
      let normX = 0;
      if (overrideTracked) {
        normX = overrideTracked.normX;
      } else if (state.mode === 'FOLLOW' && state.prevNearX !== null) {
        normX = clamp((state.prevNearX - halfW) / halfW, -1, 1);
      }
      return {
        mode: state.mode,
        normX,
        trackedNear: overrideTracked,
        nearBranches,
        farBranches,
        leftWingCount,
        rightWingCount,
        topStripHasTape,
        armedTurn: state.armedTurn,
        isBack45Turn: state.isBack45Turn,
        thresholds,
        rois,
        mask,
      };
    };

    const enterTurnMode = (turnMode, nowMs, overrideTracked) => {
      if (turnMode === 'STOP_TURN_45_LEFT' || turnMode === 'STOP_TURN_45_RIGHT') {
        const dir = turnMode === 'STOP_TURN_45_LEFT' ? 'LEFT' : 'RIGHT';
        state.isBack45Turn = state.last45TurnDir !== null && state.last45TurnDir !== dir;
      } else {
        state.isBack45Turn = false;
        state.last45TurnDir = null;
      }
      state.mode = turnMode;
      state.turnEnteredMs = nowMs;
      state.turnAlignedStreak = 0;
      state.turnVStreak = 0;
      state.turnApexStreak = 0;
      state.turnArrivalStreak = 0;
      state.armedTurn = null;
      return buildOutput(overrideTracked);
    };

    // 1. Handle active turn mode (45° slight turns + 90°/>90° sharp turns) — never stops/finishes
    const isInTurnMode =
      state.mode === 'STOP_TURN_LEFT' ||
      state.mode === 'STOP_TURN_RIGHT' ||
      state.mode === 'STOP_TURN_45_LEFT' ||
      state.mode === 'STOP_TURN_45_RIGHT';

    if (isInTurnMode) {
      const is45Mode =
        state.mode === 'STOP_TURN_45_LEFT' || state.mode === 'STOP_TURN_45_RIGHT';

      // Find a centered branch in NEAR and a single centered branch in FAR (|X| < 0.25)
      let centeredNear = null;
      for (let i = 0; i < nearBranches.length; i++) {
        const b = nearBranches[i];
        if (Math.abs(b.normX) < 0.25 && b.meanWidth < W * 0.35) {
          if (!centeredNear || Math.abs(b.normX) < Math.abs(centeredNear.normX)) {
            centeredNear = b;
          }
        }
      }

      let farCentered = null;
      for (let i = 0; i < farBranches.length; i++) {
        const b = farBranches[i];
        if (Math.abs(b.normX) < 0.25 && b.meanWidth < W * 0.35) {
          if (!farCentered || Math.abs(b.normX) < Math.abs(farCentered.normX)) {
            farCentered = b;
          }
        }
      }
      const farHasSecondVLeg =
        farCentered !== null &&
        farBranches.length >= 2 &&
        findSecondVTurnBranch(farBranches, farCentered, farMinWidth, rois.far) !== null;

      const nearStillBent45 = is45Mode && centeredNear && analyzeNearBend(centeredNear, rois, W).dir !== null;
      const isVerticallyAligned =
        centeredNear &&
        farCentered &&
        !farHasSecondVLeg &&
        !nearStillBent45 &&
        Math.abs(centeredNear.normX - farCentered.normX) < 0.3;

      if (isVerticallyAligned && now - state.turnEnteredMs >= TURN_MIN_HOLD_MS) {
        state.turnAlignedStreak++;
        if (state.turnAlignedStreak >= 3) {
          if (is45Mode) {
            const completedDir = state.mode === 'STOP_TURN_45_LEFT' ? 'LEFT' : 'RIGHT';
            state.last45TurnDir = state.isBack45Turn ? null : completedDir;
            state.isBack45Turn = false;
          }
          state.mode = 'FOLLOW';
          state.prevNearX = centeredNear.meanCenterX;
          state.lastNearSeenMs = now;
          state.turnAlignedStreak = 0;
          state.turnApexStreak = 0;
          state.turnVStreak = 0;
          state.turnArrivalStreak = 0;
          state.armedTurn = null;
          state.armedTurnMs = 0;
          return buildOutput(centeredNear);
        }
      } else {
        state.turnAlignedStreak = 0;
      }

      // Safety fallback if completely off tape for extended time during turn
      if (now - state.lastAnyTapeMs > TURN_LOST_TIMEOUT_MS) {
        state.mode = 'LOST_LINE';
        state.prevNearX = null;
        state.armedTurn = null;
        state.isBack45Turn = false;
        return buildOutput(null);
      }

      return buildOutput(centeredNear || trackedNear);
    }

    const trackedUpperHasStem = hasTrackedUpperNearStem(trackedNear, rois, H, W);

    // 2. Update nearest-neighbor continuity in NEAR ROI (and handle stepping right onto an armed turn)
    if (trackedNear) {
      state.prevNearX = trackedNear.meanCenterX;
      state.lastNearSeenMs = now;
    } else {
      // If a turn was armed while approaching and shoes just passed the corner into y>=66%, turn NOW
      if (
        state.armedTurn &&
        now - state.armedTurnMs <= 3500 &&
        farBranches.length === 0
      ) {
        return enterTurnMode(state.armedTurn, now, null);
      }

      // Check LOST_LINE (> 250ms without valid run in NEAR ROI)
      if (now - state.lastNearSeenMs > LOST_LINE_MS) {
        state.mode = 'LOST_LINE';
        state.prevNearX = null;
        state.turnApexStreak = 0;
        state.turnVStreak = 0;
        state.turnArrivalStreak = 0;
        state.armedTurn = null;
        state.isBack45Turn = false;
      }
      return buildOutput(null);
    }

    // 3. ALL-ANGLE TURNS (45° slight/back turns, 90°, >90° Hairpin): Arm when seen ahead, trigger when shoes arrive
    let primaryFar = null;
    let secondFar = null;
    if (farBranches.length > 0) {
      primaryFar = farBranches[0];
      let bestDist = Math.abs(primaryFar.meanCenterX - trackedNear.meanCenterX);
      for (let i = 1; i < farBranches.length; i++) {
        const d = Math.abs(farBranches[i].meanCenterX - trackedNear.meanCenterX);
        if (d < bestDist) {
          bestDist = d;
          primaryFar = farBranches[i];
        }
      }
      if (farBranches.length >= 2) {
        secondFar = findSecondVTurnBranch(farBranches, primaryFar, farMinWidth, rois.far);
      }
    }

    const secondNear =
      nearBranches.length >= 2
        ? findSecondVTurnBranch(nearBranches, trackedNear, minWidth, rois.near)
        : null;

    const farHasVTurn = secondFar !== null;
    const nearHasVTurn = secondNear !== null;
    const wingPeakMax = Math.max(peakLeftWing, peakRightWing);

    // 45° / slight diagonal bend shooting off in FAR (single diagonal strip, not a wide horizontal 90° arm)
    const farSharpBend =
      farBranches.length === 1 &&
      !farHasVTurn &&
      farBranches[0].maxWidth <= W * 0.28 &&
      Math.abs(farBranches[0].normX - trackedNear.normX) >= 0.18 &&
      (wingPeakMax >= 25 || Math.abs(farBranches[0].normX) >= 0.24);

    const farCornerApexReached =
      (farBranches.length === 0 && wingPeakMax >= 60) ||
      (farBranches.length === 1 &&
        !topStripHasTape &&
        farBranches[0].maxWidth > W * 0.28 &&
        Math.max(leftWingCount, rightWingCount) >= 60);

    if (farHasVTurn || nearHasVTurn) {
      state.turnVStreak++;
    } else {
      state.turnVStreak = 0;
    }

    if (farCornerApexReached || farSharpBend) {
      state.turnApexStreak++;
    } else {
      state.turnApexStreak = 0;
    }

    // Arm upcoming turn direction while user keeps walking down the incoming stem
    if (state.turnVStreak >= 2 || state.turnApexStreak >= 2) {
      let candidateDir = null;
      const wingDiff = peakLeftWing - peakRightWing;

      if (farHasVTurn && secondFar) {
        candidateDir =
          secondFar.meanCenterX < primaryFar.meanCenterX
            ? 'STOP_TURN_LEFT'
            : 'STOP_TURN_RIGHT';
      } else if (nearHasVTurn && secondNear) {
        candidateDir =
          secondNear.meanCenterX < trackedNear.meanCenterX
            ? 'STOP_TURN_LEFT'
            : 'STOP_TURN_RIGHT';
      } else if (farCornerApexReached) {
        if (
          Math.abs(wingDiff) >= 35 &&
          wingPeakMax >= 60 &&
          wingPeakMax >= Math.min(peakLeftWing, peakRightWing) * 1.4
        ) {
          candidateDir = wingDiff > 0 ? 'STOP_TURN_LEFT' : 'STOP_TURN_RIGHT';
        }
      } else if (farSharpBend && primaryFar) {
        candidateDir =
          primaryFar.normX < trackedNear.normX
            ? 'STOP_TURN_45_LEFT'
            : 'STOP_TURN_45_RIGHT';
      }

      if (candidateDir) {
        const is45ArmedSameSide =
          (state.armedTurn === 'STOP_TURN_45_LEFT' && candidateDir === 'STOP_TURN_LEFT') ||
          (state.armedTurn === 'STOP_TURN_45_RIGHT' && candidateDir === 'STOP_TURN_RIGHT');
        const hasHardTurnEvidence = farHasVTurn || nearHasVTurn || (farBranches.length === 1 && farBranches[0].maxWidth > W * 0.28);
        if (!is45ArmedSameSide || hasHardTurnEvidence) {
          state.armedTurn = candidateDir;
        }
        state.armedTurnMs = now;
        state.straightCancelStreak = 0;
      }
    } else if (state.armedTurn) {
      // Keep armed turn alive while FAR stays empty during approach; disarm only on sustained centered straight line
      if (farBranches.length === 0) {
        state.armedTurnMs = now;
        state.straightCancelStreak = 0;
      } else if (
        farBranches.length === 1 &&
        !farHasVTurn &&
        !farSharpBend &&
        topStripHasTape &&
        wingPeakMax < 45 &&
        Math.abs(farBranches[0].normX - trackedNear.normX) < 0.25
      ) {
        state.straightCancelStreak++;
        if (state.straightCancelStreak >= 6) {
          state.armedTurn = null;
          state.armedTurnMs = 0;
          state.straightCancelStreak = 0;
        }
      } else if (now - state.armedTurnMs > 3500) {
        state.armedTurn = null;
      }
    }

    // Verify shoes have reached the turn:
    // - 90° & >90° hairpin: FAR lost forward line AND tracked incoming stem ended before y=60%
    // - 45° / slight turn: NEAR itself bends diagonally while FAR is empty or shifted further in the same direction
    const nearBend = analyzeNearBend(trackedNear, rois, W);
    const nearBendDir = nearBend.dir;
    const farDivergedSameWay =
      nearBendDir !== null &&
      (farBranches.length === 0 ||
        (primaryFar !== null &&
          Math.abs(primaryFar.normX) >= 0.24 &&
          ((nearBendDir === 'STOP_TURN_45_LEFT' && primaryFar.normX <= nearBend.botNormX - 0.12) ||
            (nearBendDir === 'STOP_TURN_45_RIGHT' && primaryFar.normX >= nearBend.botNormX + 0.12))));

    const farClearedForward =
      farBranches.length === 0 ||
      (farBranches.length === 1 &&
        !topStripHasTape &&
        Math.abs(farBranches[0].normX) >= 0.45 &&
        wingPeakMax >= 45);

    const shoesAtTurn =
      (farClearedForward && !trackedUpperHasStem) || farDivergedSameWay;

    if (shoesAtTurn) {
      let triggerDir = null;
      if (farDivergedSameWay && nearBendDir) {
        const is45Armed =
          state.armedTurn === 'STOP_TURN_45_LEFT' || state.armedTurn === 'STOP_TURN_45_RIGHT';
        const isHardTurn = farHasVTurn || nearHasVTurn;
        triggerDir =
          !is45Armed && isHardTurn && (state.armedTurn === 'STOP_TURN_LEFT' || state.armedTurn === 'STOP_TURN_RIGHT')
            ? state.armedTurn
            : nearBendDir;
      } else if (state.armedTurn) {
        triggerDir = state.armedTurn;
      } else {
        const wingDiff = peakLeftWing - peakRightWing;
        if (
          Math.abs(wingDiff) >= 35 &&
          wingPeakMax >= 60 &&
          wingPeakMax >= Math.min(peakLeftWing, peakRightWing) * 1.4
        ) {
          triggerDir = wingDiff > 0 ? 'STOP_TURN_LEFT' : 'STOP_TURN_RIGHT';
        }
      }

      if (triggerDir) {
        state.turnArrivalStreak++;
        if (state.turnArrivalStreak >= 2) {
          return enterTurnMode(triggerDir, now, trackedNear);
        }
      } else {
        state.turnArrivalStreak = 0;
      }
    } else {
      state.turnArrivalStreak = 0;
    }

    if (farBranches.length === 1) {
      state.lastFarNormX = farBranches[0].normX;
    }

    // 6. Normal FOLLOW steering using NEAR ROI tracked X (-1.0 to +1.0)
    state.mode = 'FOLLOW';
    return buildOutput(trackedNear);
  }

  // Export pure functions for automated testing in Node.js
  const pureApi = {
    computeRoiRects,
    computePatchStats,
    computeThresholds,
    classifyBand,
    findRunsInRow,
    analyzeRoiRuns,
    countWingPixels,
    checkTopStripHasTape,
    createTrackerState,
    analyzeFrame,
    DEFAULT_CALIBRATION,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = pureApi;
  }
  if (typeof document === 'undefined') {
    return;
  }

  // =========================================================================
  // Zero-Latency Stereo Audio + Non-Queueing Speech Engine
  // =========================================================================

  class AudioEngine {
    constructor() {
      this.ctx = null;
      this.enabled = false;
      this.lastMode = null;
      this.inCenterWindow = true;
      this.lastAdjustSide = null;
      this.lastBeepMs = 0;
      this.lastChirpMs = 0;
      this.lastSpeechMs = 0;
      this.speakTimer = null;
      this.speakToken = 0;
      this.buzzNodes = null;
    }

    unlock() {
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return false;
        this.ctx = new AudioCtx({ latencyHint: 'interactive' });
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      // 1-sample silent buffer unlock for iOS Safari
      try {
        const buf = this.ctx.createBuffer(1, 1, 22050);
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.ctx.destination);
        src.start(0);
      } catch (_) {}

      if ('speechSynthesis' in window) {
        try {
          window.speechSynthesis.getVoices();
        } catch (_) {}
      }
      return true;
    }

    start() {
      this.unlock();
      this.enabled = true;
      this.lastMode = null;
      this.inCenterWindow = true;
      this.lastAdjustSide = null;
      this.lastBeepMs = 0;
      this.lastChirpMs = 0;
      this.lastSpeechMs = 0;
    }

    stop() {
      this.enabled = false;
      this.lastMode = null;
      this.inCenterWindow = true;
      this.lastAdjustSide = null;
      this.stopBuzz();
      this.cancelSpeech();
    }

    cancelSpeech() {
      this.speakToken++;
      if (this.speakTimer !== null) {
        clearTimeout(this.speakTimer);
        this.speakTimer = null;
      }
      if ('speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
        } catch (_) {}
      }
    }

    speakImmediate(text) {
      if (!('speechSynthesis' in window) || !this.enabled) return;
      const wasActive =
        window.speechSynthesis.speaking || window.speechSynthesis.pending;
      this.cancelSpeech();
      const token = ++this.speakToken;

      const doSpeak = () => {
        if (!this.enabled || token !== this.speakToken) return;
        try {
          const utter = new SpeechSynthesisUtterance(text);
          utter.rate = 1.12;
          utter.pitch = 1.0;
          utter.volume = 1.0;
          window.speechSynthesis.speak(utter);
        } catch (_) {}
      };

      // Small 20ms defer only when interrupting active speech avoids WebKit cancel+speak drop bug
      if (wasActive) {
        this.speakTimer = setTimeout(doSpeak, 20);
      } else {
        doSpeak();
      }
    }

    playTone(freq, durationSec, panValue, startOffsetSec = 0, gainPeak = 0.24, type = 'sine') {
      if (!this.ctx || !this.enabled) return;
      const t0 = this.ctx.currentTime + startOffsetSec;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      const panner = this.ctx.createStereoPanner();

      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0);
      panner.pan.setValueAtTime(clamp(panValue, -1, 1), t0);

      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(gainPeak, t0 + 0.006);
      gain.gain.setValueAtTime(gainPeak, Math.max(t0 + 0.007, t0 + durationSec - 0.012));
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + durationSec);

      osc.connect(gain);
      gain.connect(panner);
      panner.connect(this.ctx.destination);

      osc.start(t0);
      osc.stop(t0 + durationSec + 0.01);
    }

    playDoubleChirp(panValue) {
      this.playTone(940, 0.048, panValue, 0, 0.25, 'triangle');
      this.playTone(1160, 0.052, panValue, 0.085, 0.27, 'triangle');
    }

    startBuzz() {
      if (!this.ctx || this.buzzNodes || !this.enabled) return;
      const t0 = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const filter = this.ctx.createBiquadFilter();
      const gain = this.ctx.createGain();
      const panner = this.ctx.createStereoPanner();

      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(180, t0);

      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(560, t0);

      panner.pan.setValueAtTime(0, t0);

      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.2, t0 + 0.02);

      osc.connect(filter);
      filter.connect(gain);
      gain.connect(panner);
      panner.connect(this.ctx.destination);

      osc.start(t0);
      this.buzzNodes = { osc, gain };
    }

    stopBuzz() {
      if (!this.buzzNodes || !this.ctx) {
        this.buzzNodes = null;
        return;
      }
      const { osc, gain } = this.buzzNodes;
      this.buzzNodes = null;
      try {
        const t0 = this.ctx.currentTime;
        gain.gain.cancelScheduledValues(t0);
        gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), t0);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.02);
        osc.stop(t0 + 0.03);
      } catch (_) {}
    }

    update(mode, normX, now, isBack45Turn = false) {
      if (!this.enabled || !this.ctx) return;
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }

      const enteredNewMode = mode !== this.lastMode;
      if (enteredNewMode && this.lastMode === 'LOST_LINE') {
        this.stopBuzz();
      }
      const isTurnSpeechMode =
        mode === 'STOP_TURN_LEFT' ||
        mode === 'STOP_TURN_RIGHT' ||
        mode === 'STOP_TURN_45_LEFT' ||
        mode === 'STOP_TURN_45_RIGHT';
      if (enteredNewMode && !isTurnSpeechMode && mode !== 'FOLLOW') {
        this.cancelSpeech();
      }
      this.lastMode = mode;

      if (mode === 'FOLLOW') {
        const absX = Math.abs(normX);
        // Calm center window with light hysteresis (exit >= 0.16, re-enter < 0.13)
        if (this.inCenterWindow) {
          if (absX >= 0.16) this.inCenterWindow = false;
        } else if (absX < 0.13) {
          this.inCenterWindow = true;
        }

        if (this.inCenterWindow) {
          if (this.lastAdjustSide !== null) {
            this.cancelSpeech();
            this.lastAdjustSide = null;
          }
          // Centered: steady 660Hz short beep every 350ms in both ears
          if (enteredNewMode || now - this.lastBeepMs >= 350) {
            this.playTone(660, 0.06, 0, 0, 0.22, 'sine');
            this.lastBeepMs = now;
          }
        } else {
          // Outside center window: immediate crisp panned adjustment + faster/higher tones
          const side = normX > 0 ? 'RIGHT' : 'LEFT';
          const sideFlipped = this.lastAdjustSide !== side;
          this.lastAdjustSide = side;

          const error = clamp((absX - 0.15) / 0.65, 0, 1);
          const intervalMs = 240 - error * 120; // 240ms -> 120ms
          const freq = 760 + error * 420; // 760Hz -> 1180Hz
          const pan = normX > 0 ? 1.0 : -1.0;
          const beepSec = Math.min(0.06, (intervalMs * 0.45) / 1000);
          if (enteredNewMode || sideFlipped || now - this.lastBeepMs >= intervalMs) {
            this.playTone(freq, beepSec, pan, 0, 0.27, 'sine');
            this.lastBeepMs = now;
          }

          if (absX >= 0.25 && (sideFlipped || now - this.lastSpeechMs >= 1600)) {
            this.speakImmediate(normX > 0 ? 'Adjust Right' : 'Adjust Left');
            this.lastSpeechMs = now;
          }
        }
        return;
      }

      if (mode === 'STOP_TURN_45_LEFT' || mode === 'STOP_TURN_45_RIGHT') {
        const isLeft = mode === 'STOP_TURN_45_LEFT';
        const pan = isLeft ? -1.0 : 1.0;
        const prompt = isBack45Turn
          ? isLeft
            ? '45 degrees back left'
            : '45 degrees back right'
          : isLeft
            ? '45 degrees left'
            : '45 degrees right';

        if (enteredNewMode || now - this.lastSpeechMs >= TURN_SPEECH_THROTTLE_MS) {
          this.speakImmediate(prompt);
          this.lastSpeechMs = now;
        }
        if (enteredNewMode || now - this.lastChirpMs >= 380) {
          this.playDoubleChirp(pan);
          this.lastChirpMs = now;
        }
        return;
      }

      if (mode === 'STOP_TURN_LEFT' || mode === 'STOP_TURN_RIGHT') {
        const isLeft = mode === 'STOP_TURN_LEFT';
        const pan = isLeft ? -1.0 : 1.0;

        if (enteredNewMode || now - this.lastSpeechMs >= TURN_SPEECH_THROTTLE_MS) {
          this.speakImmediate(isLeft ? 'Turn Left' : 'Turn Right');
          this.lastSpeechMs = now;
        }
        if (enteredNewMode || now - this.lastChirpMs >= 380) {
          this.playDoubleChirp(pan);
          this.lastChirpMs = now;
        }
        return;
      }

      if (mode === 'LOST_LINE') {
        this.startBuzz();
      }
    }
  }

  // =========================================================================
  // Application Controller (Camera, Calibration, Debug Overlay, Wake Lock)
  // =========================================================================

  const videoEl = document.getElementById('cameraVideo');
  const displayCanvas = document.getElementById('displayCanvas');
  const displayCtx = displayCanvas.getContext('2d', { alpha: false });

  const procCanvas = document.createElement('canvas');
  const procCtx = procCanvas.getContext('2d', { willReadFrequently: true, alpha: false });

  const stateBannerEl = document.getElementById('stateBanner');
  const stateIconEl = document.getElementById('stateIcon');
  const stateTextEl = document.getElementById('stateText');
  const steerReadoutEl = document.getElementById('steerReadout');
  const audioBadgeEl = document.getElementById('audioBadge');
  const fpsReadoutEl = document.getElementById('fpsReadout');
  const threshReadoutEl = document.getElementById('threshReadout');

  const debugToggleBtn = document.getElementById('debugToggleBtn');
  const wakeLockBtn = document.getElementById('wakeLockBtn');
  const calToastEl = document.getElementById('calToast');
  const calToastTextEl = document.getElementById('calToastText');
  const calCancelBtn = document.getElementById('calCancelBtn');

  const cameraOverlayEl = document.getElementById('cameraOverlay');
  const cameraErrorMsgEl = document.getElementById('cameraErrorMsg');
  const retryCameraBtn = document.getElementById('retryCameraBtn');

  const sensitivitySlider = document.getElementById('sensitivitySlider');
  const sensitivityVal = document.getElementById('sensitivityVal');
  const minWidthSlider = document.getElementById('minWidthSlider');
  const minWidthVal = document.getElementById('minWidthVal');

  const calTapeBtn = document.getElementById('calTapeBtn');
  const calCarpetBtn = document.getElementById('calCarpetBtn');
  const tapeSwatchEl = document.getElementById('tapeSwatch');
  const carpetSwatchEl = document.getElementById('carpetSwatch');
  const tapeStatsEl = document.getElementById('tapeStats');
  const carpetStatsEl = document.getElementById('carpetStats');

  const audioToggleBtn = document.getElementById('audioToggleBtn');

  const audioEngine = new AudioEngine();
  let trackerState = createTrackerState(performance.now());

  let calibration = loadCalibration();
  let sensitivity = Number(sensitivitySlider.value);
  let minWidth = Number(minWidthSlider.value);
  let showDebugOverlay = true;
  let calMode = null; // null | 'tape' | 'carpet'
  let tapMarker = null; // { x, y, label, untilMs }

  let wakeLockDesired = false;
  let wakeLockSentinel = null;
  let userTouchedWakeLock = false;

  let procW = PROC_WIDTH;
  let procH = 854;
  let lastFrameMs = 0;
  let fpsCount = 0;
  let fpsWindowStart = performance.now();
  let currentFps = 0;
  let cameraReady = false;
  let rafId = null;

  function cloneCalibration(src) {
    return {
      tape: { ...src.tape },
      carpet: { ...src.carpet },
    };
  }

  function loadCalibration() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.tape?.lum >= 0 && parsed?.carpet?.lum >= 0) {
          return parsed;
        }
      }
    } catch (_) {}
    return cloneCalibration(DEFAULT_CALIBRATION);
  }

  function saveCalibration() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(calibration));
    } catch (_) {}
  }

  function updateSliderCssVars(slider) {
    slider.style.setProperty('--attr-min', slider.min || '0');
    slider.style.setProperty('--attr-max', slider.max || '100');
    slider.style.setProperty('--control-value', slider.value);
    slider.setAttribute('aria-valuetext', slider === minWidthSlider ? `${slider.value} px` : slider.value);
  }

  function refreshCalibrationUI() {
    const t = calibration.tape;
    const c = calibration.carpet;
    tapeSwatchEl.style.backgroundColor = `rgb(${Math.round(t.r)}, ${Math.round(t.g)}, ${Math.round(t.b)})`;
    carpetSwatchEl.style.backgroundColor = `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`;
    tapeStatsEl.textContent = `W:${Math.round(t.warmth)} L:${Math.round(t.lum)}`;
    carpetStatsEl.textContent = `W:${Math.round(c.warmth)} L:${Math.round(c.lum)}`;

    const thresh = computeThresholds(calibration, sensitivity);
    threshReadoutEl.textContent = `W≥${Math.round(thresh.warmthThresh)} L>${Math.round(thresh.lumThresh)}`;
  }

  function setCalibrationMode(mode) {
    calMode = calMode === mode ? null : mode;
    calTapeBtn.classList.toggle('cal-active', calMode === 'tape');
    calCarpetBtn.classList.toggle('cal-active', calMode === 'carpet');
    if (calMode) {
      calToastTextEl.textContent =
        calMode === 'tape'
          ? 'Tap the BEIGE TAPE on screen (15×15 sample)'
          : 'Tap the GRAY CARPET on screen (15×15 sample)';
      calToastEl.classList.remove('hidden');
    } else {
      calToastEl.classList.add('hidden');
    }
  }

  function syncCanvasSize() {
    const cw = displayCanvas.clientWidth || window.innerWidth;
    const ch = displayCanvas.clientHeight || window.innerHeight;
    const aspect = ch / Math.max(1, cw);
    const nextH = clamp(Math.round(PROC_WIDTH * aspect), 480, 1040);

    if (procCanvas.width !== PROC_WIDTH || procCanvas.height !== nextH) {
      procW = PROC_WIDTH;
      procH = nextH;
      procCanvas.width = procW;
      procCanvas.height = procH;
      displayCanvas.width = procW;
      displayCanvas.height = procH;
    }
  }

  function drawCroppedVideoToProc() {
    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    if (!vw || !vh) return false;

    const videoAspect = vw / vh;
    const procAspect = procW / procH;
    let sx = 0;
    let sy = 0;
    let sw = vw;
    let sh = vh;

    if (videoAspect > procAspect) {
      sh = vh;
      sw = vh * procAspect;
      sx = (vw - sw) * 0.5;
    } else {
      sw = vw;
      sh = vw / procAspect;
      sy = (vh - sh) * 0.5;
    }

    procCtx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, procW, procH);
    return true;
  }

  function renderDebugOverlay(roiImg, result, now) {
    const {
      rois,
      mask,
      trackedNear,
      nearBranches,
      farBranches,
      leftWingCount,
      rightWingCount,
      topStripHasTape,
    } = result;
    const bandH = rois.bandY1 - rois.bandY0;

    // 1. Paint bright green detected pixels + cyan tracked run pixels directly into roiImg
    const out = roiImg.data;
    const len = procW * bandH;
    for (let i = 0; i < len; i++) {
      if (mask[i] === 1) {
        const p = i * 4;
        // Bright green overlay blended sharply onto tape pixels
        out[p] = 0;
        out[p + 1] = 255;
        out[p + 2] = 68;
      }
    }

    // Highlight tracked NEAR run segments in bright cyan (#00ffff)
    if (trackedNear) {
      const segs = trackedNear.segments;
      for (let s = 0; s < segs.length; s++) {
        const seg = segs[s];
        const rowOffset = (seg.y - rois.bandY0) * procW;
        for (let x = seg.startX; x <= seg.endX; x++) {
          if (mask[rowOffset + x] === 1) {
            const p = (rowOffset + x) * 4;
            out[p] = 0;
            out[p + 1] = 245;
            out[p + 2] = 255;
          }
        }
      }
    }

    displayCtx.putImageData(roiImg, 0, rois.bandY0);

    // 2. Dim ignored zones (top 15% and bottom 30%)
    displayCtx.fillStyle = 'rgba(0, 0, 0, 0.45)';
    displayCtx.fillRect(0, 0, procW, rois.ignoreTopY);
    displayCtx.fillRect(0, rois.ignoreBottomY, procW, procH - rois.ignoreBottomY);

    displayCtx.font = 'bold 11px system-ui, sans-serif';
    displayCtx.fillStyle = 'rgba(255, 255, 255, 0.65)';
    displayCtx.fillText('IGNORED TOP 15%', 10, Math.max(14, rois.ignoreTopY - 6));
    displayCtx.fillText('IGNORED BOTTOM 30% (SHOES)', 10, rois.ignoreBottomY + 14);

    // 3. Draw Top Strip T-bar guard
    displayCtx.save();
    displayCtx.setLineDash([5, 4]);
    displayCtx.strokeStyle = topStripHasTape ? '#22c55e' : 'rgba(248, 250, 252, 0.55)';
    displayCtx.lineWidth = 1.5;
    displayCtx.strokeRect(
      rois.topStrip.x0,
      rois.topStrip.y0,
      rois.topStrip.x1 - rois.topStrip.x0,
      rois.topStrip.y1 - rois.topStrip.y0
    );
    displayCtx.fillStyle = topStripHasTape ? '#4ade80' : '#cbd5e1';
    displayCtx.fillText(
      topStripHasTape ? 'TOP STRIP: TAPE' : 'TOP STRIP: CLEAR',
      rois.topStrip.x0 + 4,
      rois.topStrip.y0 + 12
    );
    displayCtx.restore();

    // 4. Draw 4 explicit ROIs
    const drawBox = (rect, color, label, labelY = rect.y0 + 14) => {
      displayCtx.strokeStyle = color;
      displayCtx.lineWidth = 2;
      displayCtx.strokeRect(rect.x0, rect.y0, rect.x1 - rect.x0, rect.y1 - rect.y0);
      displayCtx.fillStyle = color;
      displayCtx.fillText(label, rect.x0 + 5, labelY);
    };

    drawBox(rois.far, '#fbbf24', `FAR (${farBranches.length})`);
    drawBox(rois.near, '#38bdf8', `NEAR (${nearBranches.length})`);
    drawBox(
      rois.leftWing,
      '#c084fc',
      `L-WING ${leftWingCount}`,
      Math.round((rois.leftWing.y0 + rois.leftWing.y1) * 0.5)
    );
    drawBox(
      rois.rightWing,
      '#c084fc',
      `R-WING ${rightWingCount}`,
      Math.round((rois.rightWing.y0 + rois.rightWing.y1) * 0.5)
    );

    // Center reference line & |X| < 0.15 center window rails inside NEAR
    const cx = procW * 0.5;
    const cwHalf = procW * 0.5 * 0.15;
    displayCtx.save();
    displayCtx.setLineDash([4, 4]);
    displayCtx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    displayCtx.beginPath();
    displayCtx.moveTo(cx, rois.bandY0);
    displayCtx.lineTo(cx, rois.ignoreBottomY);
    displayCtx.stroke();

    displayCtx.strokeStyle = 'rgba(52, 211, 153, 0.72)';
    displayCtx.lineWidth = 1.5;
    displayCtx.beginPath();
    displayCtx.moveTo(cx - cwHalf, rois.near.y0);
    displayCtx.lineTo(cx - cwHalf, rois.near.y1);
    displayCtx.moveTo(cx + cwHalf, rois.near.y0);
    displayCtx.lineTo(cx + cwHalf, rois.near.y1);
    displayCtx.stroke();
    displayCtx.restore();

    // Draw FAR branch markers
    for (let i = 0; i < farBranches.length; i++) {
      const fb = farBranches[i];
      displayCtx.strokeStyle = '#fbbf24';
      displayCtx.lineWidth = 2;
      displayCtx.beginPath();
      displayCtx.arc(
        fb.meanCenterX,
        (rois.far.y0 + rois.far.y1) * 0.5,
        7,
        0,
        Math.PI * 2
      );
      displayCtx.stroke();
    }

    // Draw NEAR tracked run reticle in cyan + 60% shoe-arrival trigger threshold
    const toeGateY = Math.floor(procH * 0.6);
    displayCtx.save();
    displayCtx.setLineDash([4, 4]);
    displayCtx.strokeStyle = 'rgba(251, 191, 36, 0.55)';
    displayCtx.lineWidth = 1;
    displayCtx.beginPath();
    displayCtx.moveTo(rois.near.x0, toeGateY);
    displayCtx.lineTo(rois.near.x1, toeGateY);
    displayCtx.stroke();
    displayCtx.restore();

    if (result.armedTurn) {
      const armedText =
        result.armedTurn === 'STOP_TURN_45_LEFT'
          ? 'ARMED: 45° LEFT'
          : result.armedTurn === 'STOP_TURN_45_RIGHT'
            ? 'ARMED: 45° RIGHT'
            : result.armedTurn === 'STOP_TURN_LEFT'
              ? 'ARMED: LEFT AT TOES'
              : 'ARMED: RIGHT AT TOES';
      displayCtx.fillStyle = 'rgba(180, 83, 9, 0.88)';
      displayCtx.fillRect(rois.near.x0 + 4, rois.near.y0 - 20, 134, 17);
      displayCtx.fillStyle = '#fef3c7';
      displayCtx.fillText(armedText, rois.near.x0 + 8, rois.near.y0 - 8);
    }

    if (trackedNear) {
      const ny = (rois.near.y0 + rois.near.y1) * 0.5;
      displayCtx.strokeStyle = '#00ffff';
      displayCtx.fillStyle = '#00ffff';
      displayCtx.lineWidth = 3;
      displayCtx.beginPath();
      displayCtx.moveTo(trackedNear.meanCenterX, rois.near.y0);
      displayCtx.lineTo(trackedNear.meanCenterX, rois.near.y1);
      displayCtx.stroke();

      displayCtx.beginPath();
      displayCtx.arc(trackedNear.meanCenterX, ny, 8, 0, Math.PI * 2);
      displayCtx.stroke();
    }

    // Draw temporary tap-to-calibrate 15x15 patch indicator
    if (tapMarker && now < tapMarker.untilMs) {
      displayCtx.strokeStyle = '#ffffff';
      displayCtx.lineWidth = 2;
      displayCtx.strokeRect(tapMarker.x - 7, tapMarker.y - 7, 15, 15);
      displayCtx.fillStyle = 'rgba(0, 0, 0, 0.78)';
      displayCtx.fillRect(tapMarker.x - 42, tapMarker.y - 30, 84, 18);
      displayCtx.fillStyle = '#22d3ee';
      displayCtx.fillText(tapMarker.label, tapMarker.x - 37, tapMarker.y - 17);
    }
  }

  function updateStateBanner(result) {
    const { mode, normX, isBack45Turn } = result;
    const absX = Math.abs(normX);
    let label = mode;
    let icon = '●';
    let cls = 'state-idle';

    if (mode === 'FOLLOW') {
      if (absX < 0.15) {
        label = 'FOLLOW';
        icon = '▲';
        cls = 'state-follow-center';
      } else if (normX < 0) {
        label = absX >= 0.25 ? 'ADJUST ← LEFT' : 'FOLLOW ← LEFT';
        icon = '◀';
        cls = 'state-follow-steer';
      } else {
        label = absX >= 0.25 ? 'ADJUST RIGHT →' : 'FOLLOW RIGHT →';
        icon = '▶';
        cls = 'state-follow-steer';
      }
    } else if (mode === 'STOP_TURN_45_LEFT') {
      label = isBack45Turn ? '45° BACK LEFT' : '45° LEFT';
      icon = '↖';
      cls = 'state-turn';
    } else if (mode === 'STOP_TURN_45_RIGHT') {
      label = isBack45Turn ? '45° BACK RIGHT' : '45° RIGHT';
      icon = '↗';
      cls = 'state-turn';
    } else if (mode === 'STOP_TURN_LEFT') {
      label = 'TURN LEFT';
      icon = '↺';
      cls = 'state-turn';
    } else if (mode === 'STOP_TURN_RIGHT') {
      label = 'TURN RIGHT';
      icon = '↻';
      cls = 'state-turn';
    } else if (mode === 'LOST_LINE') {
      label = 'LOST';
      icon = '⚠';
      cls = 'state-lost';
    }

    stateBannerEl.className = `state-banner ${cls}`;
    stateIconEl.textContent = icon;
    stateTextEl.textContent = label;
    steerReadoutEl.textContent = `X: ${normX >= 0 ? '+' : ''}${normX.toFixed(2)}`;
  }

  function processLoop(now) {
    rafId = requestAnimationFrame(processLoop);

    if (!cameraReady || videoEl.readyState < 2) return;
    if (now - lastFrameMs < FRAME_INTERVAL_MS - 1.5) return;
    lastFrameMs = now;

    syncCanvasSize();
    if (!drawCroppedVideoToProc()) return;

    // Draw clean camera frame to visible canvas first
    displayCtx.drawImage(procCanvas, 0, 0);

    const roiImg = procCtx.getImageData(
      0,
      Math.floor(procH * 0.15),
      procW,
      Math.ceil(procH * 0.7) - Math.floor(procH * 0.15)
    );

    const result = analyzeFrame(
      roiImg.data,
      procW,
      procH,
      {
        calibration,
        sensitivity,
        minWidth,
        audioActive: audioEngine.enabled,
      },
      trackerState,
      now
    );

    if (showDebugOverlay) {
      renderDebugOverlay(roiImg, result, now);
    } else if (tapMarker && now < tapMarker.untilMs) {
      displayCtx.strokeStyle = '#22d3ee';
      displayCtx.lineWidth = 2;
      displayCtx.strokeRect(tapMarker.x - 7, tapMarker.y - 7, 15, 15);
    }

    updateStateBanner(result);
    audioEngine.update(result.mode, result.normX, now, result.isBack45Turn);

    fpsCount++;
    if (now - fpsWindowStart >= 500) {
      currentFps = Math.round((fpsCount * 1000) / (now - fpsWindowStart));
      fpsReadoutEl.textContent = `${currentFps} FPS`;
      fpsCount = 0;
      fpsWindowStart = now;
    }
  }

  // =========================================================================
  // Camera & Wake Lock Management
  // =========================================================================

  async function startCamera() {
    cameraOverlayEl.classList.add('hidden');
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      cameraErrorMsgEl.textContent =
        'Camera access requires HTTPS or localhost. Open this page over HTTPS to use the rear camera.';
      cameraOverlayEl.classList.remove('hidden');
      return;
    }

    const constraintsList = [
      {
        video: {
          facingMode: { exact: 'environment' },
          width: { ideal: 720 },
          height: { ideal: 1280 },
          frameRate: { ideal: 30, max: 30 },
        },
        audio: false,
      },
      {
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 720 },
          height: { ideal: 1280 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      },
      { video: { facingMode: 'environment' }, audio: false },
      { video: true, audio: false },
    ];

    let stream = null;
    let lastErr = null;
    for (const c of constraintsList) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(c);
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!stream) {
      cameraErrorMsgEl.textContent =
        lastErr?.name === 'NotAllowedError'
          ? 'Camera permission was denied. Enable camera access in browser settings and retry.'
          : `Could not open rear camera (${lastErr?.message || 'Unknown error'}).`;
      cameraOverlayEl.classList.remove('hidden');
      return;
    }

    videoEl.srcObject = stream;
    try {
      await videoEl.play();
    } catch (_) {}

    cameraReady = true;
    trackerState = createTrackerState(performance.now());
    stateTextEl.textContent = 'READY';

    if (rafId === null) {
      rafId = requestAnimationFrame(processLoop);
    }
  }

  function updateWakeLockUI(supported = 'wakeLock' in navigator) {
    if (!supported) {
      wakeLockBtn.textContent = 'WAKE N/A';
      wakeLockBtn.disabled = true;
      wakeLockBtn.classList.remove('active');
      wakeLockBtn.setAttribute('aria-pressed', 'false');
      return;
    }
    const active = wakeLockDesired && wakeLockSentinel !== null;
    wakeLockBtn.textContent = active ? 'WAKE ON' : wakeLockDesired ? 'WAKE WAIT' : 'WAKE OFF';
    wakeLockBtn.classList.toggle('active', wakeLockDesired);
    wakeLockBtn.setAttribute('aria-pressed', String(wakeLockDesired));
  }

  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) {
      updateWakeLockUI(false);
      return;
    }
    try {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel.addEventListener('release', () => {
        wakeLockSentinel = null;
        updateWakeLockUI();
      });
    } catch (_) {
      wakeLockSentinel = null;
    }
    updateWakeLockUI();
  }

  async function setWakeLockEnabled(enabled) {
    wakeLockDesired = enabled;
    if (!enabled && wakeLockSentinel) {
      try {
        await wakeLockSentinel.release();
      } catch (_) {}
      wakeLockSentinel = null;
      updateWakeLockUI();
      return;
    }
    if (enabled) {
      await requestWakeLock();
    } else {
      updateWakeLockUI();
    }
  }

  // =========================================================================
  // Event Bindings
  // =========================================================================

  // Unlock AudioContext on first tap anywhere
  const unlockOnce = () => {
    audioEngine.unlock();
    window.removeEventListener('pointerdown', unlockOnce);
  };
  window.addEventListener('pointerdown', unlockOnce, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && wakeLockDesired && !wakeLockSentinel) {
      requestWakeLock();
    }
  });

  window.addEventListener('resize', syncCanvasSize);

  debugToggleBtn.addEventListener('click', () => {
    showDebugOverlay = !showDebugOverlay;
    debugToggleBtn.textContent = showDebugOverlay ? 'DEBUG ON' : 'DEBUG OFF';
    debugToggleBtn.classList.toggle('active', showDebugOverlay);
    debugToggleBtn.setAttribute('aria-pressed', String(showDebugOverlay));
  });

  wakeLockBtn.addEventListener('click', () => {
    userTouchedWakeLock = true;
    setWakeLockEnabled(!wakeLockDesired);
  });

  sensitivitySlider.addEventListener('input', () => {
    sensitivity = Number(sensitivitySlider.value);
    sensitivityVal.textContent = String(sensitivity);
    updateSliderCssVars(sensitivitySlider);
    refreshCalibrationUI();
  });

  minWidthSlider.addEventListener('input', () => {
    minWidth = Number(minWidthSlider.value);
    minWidthVal.textContent = `${minWidth} px`;
    updateSliderCssVars(minWidthSlider);
  });

  calTapeBtn.addEventListener('click', () => setCalibrationMode('tape'));
  calCarpetBtn.addEventListener('click', () => setCalibrationMode('carpet'));
  calCancelBtn.addEventListener('click', () => setCalibrationMode(null));

  displayCanvas.addEventListener('pointerdown', (ev) => {
    if (!calMode || !cameraReady) return;
    ev.preventDefault();

    const rect = displayCanvas.getBoundingClientRect();
    const normTapX = clamp((ev.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const normTapY = clamp((ev.clientY - rect.top) / Math.max(1, rect.height), 0, 1);
    const cx = Math.round(normTapX * (procW - 1));
    const cy = Math.round(normTapY * (procH - 1));

    const patchX = clamp(cx - 7, 0, procW - 15);
    const patchY = clamp(cy - 7, 0, procH - 15);

    // Sample pure raw frame from procCtx (never contaminated by debug overlay)
    const patch = procCtx.getImageData(patchX, patchY, 15, 15);
    const stats = computePatchStats(patch.data, 15 * 15);

    calibration[calMode] = stats;
    saveCalibration();
    refreshCalibrationUI();

    tapMarker = {
      x: patchX + 7,
      y: patchY + 7,
      label: `${calMode.toUpperCase()} W:${Math.round(stats.warmth)}`,
      untilMs: performance.now() + 1500,
    };

    const sampledMode = calMode;
    setCalibrationMode(null);
    if (sampledMode === 'tape' && stats.warmth < 12) {
      calToastTextEl.textContent = `Warning: low warmth (W:${Math.round(stats.warmth)}) — tap directly on beige tape`;
      calToastEl.classList.remove('hidden');
      setTimeout(() => {
        if (!calMode) calToastEl.classList.add('hidden');
      }, 2600);
    }
  });

  audioToggleBtn.addEventListener('click', () => {
    if (audioEngine.enabled) {
      audioEngine.stop();
      audioToggleBtn.textContent = 'START AUDIO';
      audioToggleBtn.classList.remove('audio-running');
      audioToggleBtn.classList.add('audio-stopped');
      audioToggleBtn.setAttribute('aria-pressed', 'false');
      audioBadgeEl.textContent = 'AUDIO OFF';
      audioBadgeEl.classList.remove('badge-on');
      audioBadgeEl.classList.add('badge-off');
    } else {
      trackerState = createTrackerState(performance.now());
      audioEngine.start();
      audioToggleBtn.textContent = 'STOP AUDIO';
      audioToggleBtn.classList.remove('audio-stopped');
      audioToggleBtn.classList.add('audio-running');
      audioToggleBtn.setAttribute('aria-pressed', 'true');
      audioBadgeEl.textContent = 'AUDIO LIVE';
      audioBadgeEl.classList.remove('badge-off');
      audioBadgeEl.classList.add('badge-on');

      if (!userTouchedWakeLock && 'wakeLock' in navigator && !wakeLockDesired) {
        setWakeLockEnabled(true);
      }
    }
  });

  retryCameraBtn.addEventListener('click', startCamera);

  // Initialize UI & boot camera
  updateSliderCssVars(sensitivitySlider);
  updateSliderCssVars(minWidthSlider);
  refreshCalibrationUI();
  updateWakeLockUI('wakeLock' in navigator);
  syncCanvasSize();
  startCamera();
})(typeof window !== 'undefined' ? window : globalThis);
