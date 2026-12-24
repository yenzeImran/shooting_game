import { Suspense, useCallback, useEffect, useMemo, useRef, useState, memo } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { useGLTF, useAnimations } from '@react-three/drei';
import * as THREE from 'three';
import { clone } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { EnvironmentStage } from './EnvironmentStage';

type HandMode =
  | 'bend'
  | 'fold_hand'
  | 'punch'
  | 'open'
  | 'hold'
  | 'press_trigger'
  | 'run'
  | 'pick_up_gun'
  | 'rest';

type CameraMode = 'first' | 'third' | 'overview';
type BlockReason = 'ok' | 'wall' | 'no_floor' | 'step_up' | 'gap';
type StepStatus = 'idle' | 'moved' | 'slid' | 'blocked';

const MODES: HandMode[] = [
  'open',
  'hold',
  'fold_hand',
  'punch',
  'press_trigger',
  'bend',
  'run',
  'pick_up_gun',
  'rest',
];

// ---- Collision / stair tuning ----
const STEP_HEIGHT = 0.55;
const SNAP_DOWN = 0.65;
const FALL_SNAP = 4.0;
const SKIN = 0.04;
const CHARACTER_RADIUS = 0.28;
const FLOOR_MIN_NORMAL_Y = 0.68;
const WALL_MAX_NORMAL_Y = 0.45;
const MOVE_SPEED = 4.2;

const ONE_SHOT_MODES = new Set<HandMode>(['punch', 'pick_up_gun']);
const CHARACTER_URL = '/models/character1.glb';
const SPAWN_POS: [number, number, number] = [0, 0.5, 2];
const CHARACTER_YAW_OFFSET = 0;

function shortestAngleDiff(from: number, to: number): number {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

const GlbCharacter = memo(function GlbCharacter({
  url,
  mode,
  showBones,
  visible,
  anchorRef,
}: {
  url: string;
  mode: HandMode;
  showBones: boolean;
  visible: boolean;
  anchorRef: React.RefObject<THREE.Group | null>;
}) {
  const gltf = useGLTF(url);
  const prevModeRef = useRef<HandMode | null>(null);
  const activeClipNameRef = useRef<string | null>(null);
  const helperRef = useRef<THREE.SkeletonHelper | null>(null);
  const initialPositionApplied = useRef(false);

  const { clonedScene, clips, availableNames } = useMemo(() => {
    const scene = clone(gltf.scene);
    return {
      clonedScene: scene,
      clips: gltf.animations,
      availableNames: gltf.animations.map((c) => c.name),
    };
  }, [gltf.scene, gltf.animations]);

  useEffect(() => {
    clonedScene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
      }
    });
  }, [clonedScene]);

  const { actions, mixer } = useAnimations(clips, clonedScene);

  useEffect(() => {
    if (!showBones) return;
    const helper = new THREE.SkeletonHelper(clonedScene);
    helperRef.current = helper;
    clonedScene.add(helper);
    return () => {
      clonedScene.remove(helper);
      helper.dispose();
      helperRef.current = null;
    };
  }, [clonedScene, showBones]);

  useEffect(() => {
    if (!availableNames.length) return;
    const targetName = actions[mode] ? mode : availableNames[0];
    const next = actions[targetName];
    if (!next) return;

    if (activeClipNameRef.current === targetName && next.isRunning()) {
      return;
    }

    const prevName = prevModeRef.current;
    activeClipNameRef.current = targetName;

    if (ONE_SHOT_MODES.has(targetName as HandMode)) {
      next.setLoop(THREE.LoopOnce, 1);
      next.clampWhenFinished = true;
    } else {
      next.setLoop(THREE.LoopRepeat, Infinity);
      next.clampWhenFinished = false;
    }

    next.enabled = true;
    next.reset().setEffectiveTimeScale(1).setEffectiveWeight(1).play();

    if (prevName && prevName !== targetName && actions[prevName]) {
      actions[prevName]!.crossFadeTo(next, 0.14, true);
    }
    prevModeRef.current = targetName as HandMode;
  }, [mode, actions, availableNames]);

  useFrame((_, delta) => {
    mixer.update(Math.min(delta, 0.05));
    helperRef.current?.update();
  });

  useEffect(() => {
    if (initialPositionApplied.current) return;
    const node = anchorRef.current;
    if (!node) return;
    node.position.set(SPAWN_POS[0], SPAWN_POS[1], SPAWN_POS[2]);
    initialPositionApplied.current = true;
  }, [clonedScene, anchorRef]);

  return (
    <group ref={anchorRef} visible={visible}>
      <primitive object={clonedScene} />
    </group>
  );
});

function WalkRig({
  anchorRef,
  colliders,
  bypassCollisions,
  cameraMode,
  setCameraMode,
  mode,
  setMode,
  onTelemetry,
}: {
  anchorRef: React.RefObject<THREE.Group | null>;
  colliders: THREE.Mesh[];
  bypassCollisions: boolean;
  cameraMode: CameraMode;
  setCameraMode: React.Dispatch<React.SetStateAction<CameraMode>>;
  mode: HandMode;
  setMode: React.Dispatch<React.SetStateAction<HandMode>>;
  onTelemetry: (info: {
    x: number;
    y: number;
    z: number;
    floorY: number;
    blockReason: BlockReason;
    stepStatus: StepStatus;
    colliderCount: number;
  }) => void;
}) {
  const { camera, gl } = useThree();
  const keysRef = useRef(new Set<string>());
  const yawRef = useRef(0);
  const pitchRef = useRef(0.12);
  const raycasterRef = useRef(new THREE.Raycaster());
  const manualModeRef = useRef<HandMode>('open');
  const isDraggingRef = useRef(false);
  const lastPointerRef = useRef({ x: 0, y: 0 });
  const pivotRef = useRef(new THREE.Vector3());
  const fwdVecRef = useRef(new THREE.Vector3());
  const rightVecRef = useRef(new THREE.Vector3());
  const moveVecRef = useRef(new THREE.Vector3());
  const rayOriginRef = useRef(new THREE.Vector3());
  const rayDirRef = useRef(new THREE.Vector3(0, -1, 0));
  const tempNormalMatrix = useRef(new THREE.Matrix3());
  const tempVec3 = useRef(new THREE.Vector3());
  const blockReasonRef = useRef<BlockReason>('ok');
  const stepStatusRef = useRef<StepStatus>('idle');
  const sampledFloorYRef = useRef<number>(SPAWN_POS[1]);
  const modeRef = useRef<HandMode>(mode);
  const lastTelemetryKeyRef = useRef<string>('');
  modeRef.current = mode;

  const refreshColliderMatrices = () => {
    for (let i = 0; i < colliders.length; i++) {
      colliders[i].updateWorldMatrix(true, false);
    }
  };

  const getWorldNormal = (hit: THREE.Intersection): THREE.Vector3 | null => {
    if (!hit.face) return null;
    const mesh = hit.object as THREE.Mesh;
    const n = tempVec3.current.copy(hit.face.normal);
    tempNormalMatrix.current.getNormalMatrix(mesh.matrixWorld);
    return n.applyMatrix3(tempNormalMatrix.current).normalize();
  };

  const probeFloor = (
    x: number,
    z: number,
    refY: number,
    maxStepUp: number,
    maxDrop: number
  ): number | null => {
    if (colliders.length === 0) return refY;
    const ray = raycasterRef.current;
    const startY = refY + maxStepUp + 0.5;
    rayOriginRef.current.set(x, startY, z);
    rayDirRef.current.set(0, -1, 0);
    ray.set(rayOriginRef.current, rayDirRef.current);
    ray.near = 0;
    ray.far = maxStepUp + 0.5 + maxDrop;

    const hits = ray.intersectObjects(colliders, false);
    const minAllowedY = refY - maxDrop;
    const maxAllowedY = refY + maxStepUp;

    let bestY: number | null = null;
    for (const hit of hits) {
      const n = getWorldNormal(hit);
      if (!n || n.y < FLOOR_MIN_NORMAL_Y) continue;
      const hy = hit.point.y;
      if (hy >= minAllowedY && hy <= maxAllowedY) {
        if (bestY === null || hy > bestY) {
          bestY = hy;
        }
      }
    }
    return bestY;
  };

  const checkWall = (
    x: number,
    y: number,
    z: number,
    dirX: number,
    dirZ: number
  ): boolean => {
    if (colliders.length === 0) return false;
    const ray = raycasterRef.current;
    const baseAngle = Math.atan2(dirX, dirZ);
    const angles = [0, -0.18, 0.18];
    const heights = [y + STEP_HEIGHT + 0.14, y + 1.05];

    ray.near = 0.08;
    ray.far = CHARACTER_RADIUS + SKIN;

    for (const h of heights) {
      for (const offset of angles) {
        const a = baseAngle + offset;
        rayOriginRef.current.set(x, h, z);
        rayDirRef.current.set(Math.sin(a), 0, Math.cos(a)).normalize();
        ray.set(rayOriginRef.current, rayDirRef.current);
        const hits = ray.intersectObjects(colliders, false);
        for (const hit of hits) {
          if (hit.distance < 0.09) continue;
          const n = getWorldNormal(hit);
          if (n && Math.abs(n.y) < WALL_MAX_NORMAL_Y) {
            return true;
          }
        }
      }
    }
    return false;
  };

  useEffect(() => {
    if (!ONE_SHOT_MODES.has(mode) && mode !== 'run') {
      manualModeRef.current = mode;
    }
  }, [mode]);

  useEffect(() => {
    const dom = gl.domElement;

    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if ((e.code === 'ShiftLeft' || e.code === 'ShiftRight') && !e.repeat) {
        setCameraMode((prev) => (prev === 'first' ? 'third' : 'first'));
      } else if (!e.repeat) {
        if (e.key === '1') setCameraMode('first');
        if (e.key === '2') setCameraMode('third');
        if (e.key === '3') setCameraMode('overview');
      }
      keysRef.current.add(e.code);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      keysRef.current.delete(e.code);
    };

    const onBlur = () => {
      keysRef.current.clear();
      isDraggingRef.current = false;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (cameraMode === 'overview') return;
      isDraggingRef.current = true;
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
      if (document.pointerLockElement !== dom) {
        try {
          dom.requestPointerLock?.();
        } catch {
          // Fallback to drag-to-look in restricted frames
        }
      }
    };

    const onPointerUp = () => {
      isDraggingRef.current = false;
    };

    const onPointerMove = (e: PointerEvent) => {
      if (cameraMode === 'overview') return;

      let dx = 0;
      let dy = 0;

      if (document.pointerLockElement === dom) {
        dx = e.movementX;
        dy = e.movementY;
      } else if (isDraggingRef.current) {
        dx = e.clientX - lastPointerRef.current.x;
        dy = e.clientY - lastPointerRef.current.y;
        lastPointerRef.current = { x: e.clientX, y: e.clientY };
      } else {
        return;
      }

      const sensitivity = 0.0026;
      yawRef.current -= dx * sensitivity;
      pitchRef.current = THREE.MathUtils.clamp(
        pitchRef.current - dy * sensitivity,
        -Math.PI * 0.45,
        Math.PI * 0.45
      );
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    dom.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointermove', onPointerMove);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      dom.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointermove', onPointerMove);
    };
  }, [cameraMode, gl.domElement, setCameraMode]);

  useFrame((_, rawDelta) => {
    const anchor = anchorRef.current;
    if (!anchor) return;

    refreshColliderMatrices();

    const dt = Math.min(rawDelta, 0.05);
    const keys = keysRef.current;

    let forward = 0;
    let strafe = 0;
    if (keys.has('KeyW') || keys.has('ArrowUp')) forward += 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) forward -= 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) strafe += 1;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) strafe -= 1;

    const moving = forward !== 0 || strafe !== 0;

    const fwdVec = fwdVecRef.current.set(-Math.sin(yawRef.current), 0, -Math.cos(yawRef.current));
    const rightVec = rightVecRef.current.set(Math.cos(yawRef.current), 0, -Math.sin(yawRef.current));
    const moveVec = moveVecRef.current.set(0, 0, 0);
    if (moving) {
      moveVec.addScaledVector(fwdVec, forward).addScaledVector(rightVec, strafe).normalize();
    }

    let curX = anchor.position.x;
    let curY = anchor.position.y;
    let curZ = anchor.position.z;

    if (moving) {
      const totalDx = moveVec.x * MOVE_SPEED * dt;
      const totalDz = moveVec.z * MOVE_SPEED * dt;

      if (bypassCollisions) {
        curX += totalDx;
        curZ += totalDz;
        blockReasonRef.current = 'ok';
        stepStatusRef.current = 'moved';
      } else {
        const subSteps = 2;
        const stepDx = totalDx / subSteps;
        const stepDz = totalDz / subSteps;
        let lastReject: BlockReason = 'ok';
        let anyMoved = false;
        let anySlid = false;

        const tryStep = (
          fromX: number,
          fromY: number,
          fromZ: number,
          tx: number,
          tz: number,
          scale = 1
        ): { x: number; y: number; z: number } | null => {
          const destX = fromX + (tx - fromX) * scale;
          const destZ = fromZ + (tz - fromZ) * scale;
          const mdx = destX - fromX;
          const mdz = destZ - fromZ;
          const mlen = Math.hypot(mdx, mdz);
          if (mlen < 1e-6) return null;
          const dirX = mdx / mlen;
          const dirZ = mdz / mlen;

          const floorY = probeFloor(destX, destZ, fromY, STEP_HEIGHT, SNAP_DOWN);
          if (floorY === null) {
            const farFloor = probeFloor(destX, destZ, fromY, STEP_HEIGHT * 2, FALL_SNAP);
            lastReject = farFloor !== null && farFloor < fromY ? 'gap' : 'no_floor';
            return null;
          }

          if (checkWall(destX, Math.max(fromY, floorY), destZ, dirX, dirZ)) {
            lastReject = 'wall';
            return null;
          }

          lastReject = 'ok';
          return { x: destX, y: floorY, z: destZ };
        };

        for (let s = 0; s < subSteps; s++) {
          const tx = curX + stepDx;
          const tz = curZ + stepDz;

          let res = tryStep(curX, curY, curZ, tx, tz);
          if (res) {
            anyMoved = true;
          } else {
            if (Math.abs(stepDx) > 0) res = tryStep(curX, curY, curZ, tx, curZ);
            if (!res && Math.abs(stepDz) > 0) res = tryStep(curX, curY, curZ, curX, tz);
            if (!res && Math.abs(stepDx) > 0) res = tryStep(curX, curY, curZ, tx, curZ, 0.35);
            if (!res && Math.abs(stepDz) > 0) res = tryStep(curX, curY, curZ, curX, tz, 0.35);
            if (res) anySlid = true;
          }

          if (res) {
            curX = res.x;
            curY = THREE.MathUtils.lerp(curY, res.y, Math.min(1, dt * 24));
            curZ = res.z;
            sampledFloorYRef.current = res.y;
          } else {
            break;
          }
        }

        if (anyMoved) {
          blockReasonRef.current = 'ok';
          stepStatusRef.current = 'moved';
        } else if (anySlid) {
          blockReasonRef.current = 'ok';
          stepStatusRef.current = 'slid';
        } else {
          blockReasonRef.current = lastReject;
          stepStatusRef.current = 'blocked';
        }
      }

      const moveYaw = Math.atan2(moveVec.x, moveVec.z) + CHARACTER_YAW_OFFSET;
      anchor.rotation.y += shortestAngleDiff(anchor.rotation.y, moveYaw) * Math.min(1, dt * 16);

      const currentMode = modeRef.current;
      const desiredMode: HandMode = ONE_SHOT_MODES.has(currentMode) ? currentMode : 'run';
      if (desiredMode !== currentMode) {
        setMode(desiredMode);
      }
    } else {
      blockReasonRef.current = 'ok';
      stepStatusRef.current = 'idle';
      const idleYaw = yawRef.current + Math.PI + CHARACTER_YAW_OFFSET;
      anchor.rotation.y += shortestAngleDiff(anchor.rotation.y, idleYaw) * Math.min(1, dt * 12);

      const currentMode = modeRef.current;
      if (currentMode === 'run' && manualModeRef.current !== 'run') {
        setMode(manualModeRef.current);
      }

      if (!bypassCollisions) {
        const floorY = probeFloor(curX, curZ, curY, 0.15, FALL_SNAP);
        if (floorY !== null) {
          sampledFloorYRef.current = floorY;
          curY = THREE.MathUtils.lerp(curY, floorY, Math.min(1, dt * 18));
        }
      }
    }

    anchor.position.set(curX, curY, curZ);

    if (cameraMode === 'first') {
      camera.position.set(anchor.position.x, anchor.position.y + 1.65, anchor.position.z);
      camera.quaternion.setFromEuler(new THREE.Euler(pitchRef.current, yawRef.current, 0, 'YXZ'));
    } else if (cameraMode === 'third') {
      const pivot = pivotRef.current.set(
        anchor.position.x,
        anchor.position.y + 1.45,
        anchor.position.z
      );
      const distance = 3.2;
      const horizDist = Math.cos(pitchRef.current) * distance;
      const vertOffset = -Math.sin(pitchRef.current) * distance;

      camera.position.set(
        pivot.x + Math.sin(yawRef.current) * horizDist,
        pivot.y + vertOffset,
        pivot.z + Math.cos(yawRef.current) * horizDist
      );
      camera.lookAt(pivot);
    } else {
      camera.position.set(anchor.position.x + 10, anchor.position.y + 12, anchor.position.z + 10);
      camera.lookAt(anchor.position.x, anchor.position.y + 1.0, anchor.position.z);
    }

    const x = Number(anchor.position.x.toFixed(2));
    const y = Number(anchor.position.y.toFixed(2));
    const z = Number(anchor.position.z.toFixed(2));
    const floorY = Number(sampledFloorYRef.current.toFixed(2));
    const blockReason = blockReasonRef.current;
    const stepStatus = stepStatusRef.current;
    const colliderCount = colliders.length;
    const key = `${x}|${y}|${z}|${floorY}|${blockReason}|${stepStatus}|${colliderCount}`;
    if (key !== lastTelemetryKeyRef.current) {
      lastTelemetryKeyRef.current = key;
      onTelemetry({ x, y, z, floorY, blockReason, stepStatus, colliderCount });
    }
  });

  return null;
}

export function App() {
  const [mode, setMode] = useState<HandMode>('open');
  const [cameraMode, setCameraMode] = useState<CameraMode>('third');
  const [showBones, setShowBones] = useState(false);
  const [bypassCollisions, setBypassCollisions] = useState(false);
  const [colliders, setColliders] = useState<THREE.Mesh[]>([]);
  const [telemetry, setTelemetry] = useState<{
    x: number;
    y: number;
    z: number;
    floorY: number;
    blockReason: BlockReason;
    stepStatus: StepStatus;
    colliderCount: number;
  }>({
    x: 0,
    y: 0,
    z: 0,
    floorY: 0,
    blockReason: 'ok',
    stepStatus: 'idle',
    colliderCount: 0,
  });
  const anchorRef = useRef<THREE.Group>(null);

  const handleCollidersReady = useCallback((meshes: THREE.Mesh[]) => {
    setColliders(meshes);
  }, []);

  return (
    <div style={{ position: 'relative', width: '100vw', height: '100vh', background: '#12151c' }}>
      <div
        style={{
          position: 'fixed',
          top: 16,
          left: 16,
          zIndex: 10,
          display: 'flex',
          gap: 8,
          flexWrap: 'wrap',
          maxWidth: 620,
          padding: 10,
          borderRadius: 8,
          background: 'rgba(17, 19, 24, 0.88)',
          border: '1px solid rgba(255,255,255,0.14)',
        }}
      >
        <div style={{ width: '100%', color: '#cbd5e1', fontSize: 12 }}>
          Cam: <strong>{cameraMode}</strong> (Shift = 1st/3rd, 1/2/3 = views, drag or click for look) ·
          Pos: ({telemetry.x}, {telemetry.y}, {telemetry.z}) · FloorY: {telemetry.floorY} · Block:{' '}
          <strong>{telemetry.blockReason}</strong> · Step: <strong>{telemetry.stepStatus}</strong> ·
          Meshes: {telemetry.colliderCount}
        </div>

        {MODES.map((m) => (
          <button
            key={m}
            onClick={() => setMode(m)}
            style={{
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid rgba(255,255,255,0.2)',
              background: mode === m ? '#f8fafc' : '#1e2430',
              color: mode === m ? '#111318' : '#e5e7eb',
              fontWeight: mode === m ? 600 : 400,
              cursor: 'pointer',
            }}
          >
            {m}
          </button>
        ))}

        <button
          onClick={() => setShowBones((v) => !v)}
          style={{
            padding: '6px 10px',
            borderRadius: 6,
            border: '1px solid rgba(255,255,255,0.25)',
            background: showBones ? '#334155' : '#141820',
            color: '#f8fafc',
            cursor: 'pointer',
          }}
        >
          {showBones ? 'Hide Bones' : 'Show Bones'}
        </button>

        <button
          onClick={() => setBypassCollisions((v) => !v)}
          style={{
            padding: '6px 10px',
            borderRadius: 6,
            border: '1px solid rgba(255,255,255,0.25)',
            background: bypassCollisions ? '#854d0e' : '#141820',
            color: '#f8fafc',
            cursor: 'pointer',
          }}
        >
          {bypassCollisions ? 'Collisions: OFF' : 'Collisions: ON'}
        </button>
      </div>

      <Canvas shadows dpr={[1, 2]} camera={{ position: [1.8, 1.45, 2.5], fov: 45 }}>
        <Suspense fallback={null}>
          <EnvironmentStage onCollidersReady={handleCollidersReady} />
          <GlbCharacter
            url={CHARACTER_URL}
            mode={mode}
            showBones={showBones}
            visible={cameraMode === 'third'}
            anchorRef={anchorRef}
          />
          <WalkRig
            anchorRef={anchorRef}
            colliders={colliders}
            bypassCollisions={bypassCollisions}
            cameraMode={cameraMode}
            setCameraMode={setCameraMode}
            mode={mode}
            setMode={setMode}
            onTelemetry={setTelemetry}
          />
        </Suspense>
      </Canvas>
    </div>
  );
}

useGLTF.preload(CHARACTER_URL);

export default App;