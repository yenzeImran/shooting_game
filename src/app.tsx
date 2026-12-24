import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { useGLTF, useAnimations } from '@react-three/drei';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import * as THREE from 'three';
import { clone } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { EnvironmentStage } from './environment';

type CharacterAction =
  | 'bend'
  | 'fold_hand'
  | 'punch'
  | 'jab'
  | 'hook_punch'
  | 'uppercut'
  | 'kick'
  | 'front_kick'
  | 'roundhouse_kick'
  | 'knee_strike'
  | 'elbow_strike'
  | 'combat_guard'
  | 'block_guard'
  | 'open'
  | 'hold'
  | 'press_trigger'
  | 'run'
  | 'pick_up_gun'
  | 'rest';

type CameraMode = 'first' | 'third' | 'overview';

interface ClipDriftReport {
  clipName: string;
  duration: number;
  rootTrack: string;
  rootRotDriftDeg: number;
  rootPosDrift: number;
  maxRotDriftDeg: number;
  worstRotTrack: string;
}

interface WeaponState {
  ammo: number;
  magSize: number;
  reserve: number;
  reloading: boolean;
  ads: boolean;
  lastHit: string;
}

interface ShotSignal {
  id: number;
  time: number;
}

interface GunSocketTransform {
  pos: [number, number, number];
  rot: [number, number, number];
  scale: number;
}

const ACTIONS: CharacterAction[] = [
  'combat_guard',
  'block_guard',
  'jab',
  'punch',
  'hook_punch',
  'uppercut',
  'elbow_strike',
  'kick',
  'front_kick',
  'roundhouse_kick',
  'knee_strike',
  'open',
  'hold',
  'fold_hand',
  'press_trigger',
  'bend',
  'run',
  'pick_up_gun',
  'rest',
];

const ONE_SHOT_ACTIONS = new Set<CharacterAction>([
  'punch',
  'jab',
  'hook_punch',
  'uppercut',
  'kick',
  'front_kick',
  'roundhouse_kick',
  'knee_strike',
  'elbow_strike',
  'pick_up_gun',
  'press_trigger',
]);

const CHARACTER_URL = '/models/character1.glb';
const GUN_URL = '/models/m4a1.glb';
const SPAWN_POS: [number, number, number] = [0, 0.5, 2];
const DRIFT_THRESHOLD_DEG = 5;
const MAG_SIZE = 30;
const FIRE_COOLDOWN_MS = 110;

const DEFAULT_GUN_SOCKET: GunSocketTransform = {
  pos: [0.02, 0.06, 0.06],
  rot: [Math.PI / 2, 0, -Math.PI / 2],
  scale: 0.48,
};

const RIGHT_HAND_BONE_PATTERNS = [
  /right.*hand/i,
  /hand.*r$/i,
  /hand_r/i,
  /mixamorigrighthand/i,
  /right.*wrist/i,
  /r_hand/i,
  /wrist.*r/i,
];

function configureCharacterLoader(loader: { setMeshoptDecoder?: (decoder: unknown) => void }) {
  loader.setMeshoptDecoder?.(MeshoptDecoder);
}

function findRightHandBone(root: THREE.Object3D): THREE.Object3D | null {
  let matched: THREE.Object3D | null = null;
  root.traverse((obj) => {
    if (matched) return;
    const bone = obj as THREE.Bone;
    if (bone.isBone && RIGHT_HAND_BONE_PATTERNS.some((re) => re.test(obj.name))) {
      matched = obj;
    }
  });
  return matched;
}

function compareClipsStartToEnd(clips: THREE.AnimationClip[]): Record<string, ClipDriftReport> {
  const qStart = new THREE.Quaternion();
  const qEnd = new THREE.Quaternion();
  const vStart = new THREE.Vector3();
  const vEnd = new THREE.Vector3();

  const reports: Record<string, ClipDriftReport> = {};

  for (const clip of clips) {
    let maxRotDriftDeg = 0;
    let worstRotTrack = '(none)';
    let rootTrack = '(none)';
    let rootRotDriftDeg = 0;
    let rootPosDrift = 0;

    for (const track of clip.tracks) {
      if (track instanceof THREE.QuaternionKeyframeTrack && track.values.length >= 8) {
        qStart.fromArray(track.values, 0).normalize();
        qEnd.fromArray(track.values, track.values.length - 4).normalize();
        const deg = THREE.MathUtils.radToDeg(qStart.angleTo(qEnd));

        if (deg > maxRotDriftDeg) {
          maxRotDriftDeg = deg;
          worstRotTrack = track.name;
        }

        if (rootTrack === '(none)' && /(hips|pelvis|root|node_?2|^2\b)/i.test(track.name)) {
          rootTrack = track.name;
          rootRotDriftDeg = deg;
        }
      } else if (track instanceof THREE.VectorKeyframeTrack && track.values.length >= 6) {
        if (/(hips|pelvis|root|position)/i.test(track.name)) {
          vStart.fromArray(track.values, 0);
          vEnd.fromArray(track.values, track.values.length - 3);
          const dist = vStart.distanceTo(vEnd);
          if (dist > rootPosDrift) {
            rootPosDrift = dist;
          }
        }
      }
    }

    if (rootTrack === '(none)' && clip.tracks.length > 0) {
      const firstQuat = clip.tracks.find(
        (t): t is THREE.QuaternionKeyframeTrack =>
          t instanceof THREE.QuaternionKeyframeTrack && t.values.length >= 8
      );
      if (firstQuat) {
        rootTrack = firstQuat.name;
        qStart.fromArray(firstQuat.values, 0).normalize();
        qEnd.fromArray(firstQuat.values, firstQuat.values.length - 4).normalize();
        rootRotDriftDeg = THREE.MathUtils.radToDeg(qStart.angleTo(qEnd));
      }
    }

    reports[clip.name] = {
      clipName: clip.name,
      duration: Number(clip.duration.toFixed(2)),
      rootTrack,
      rootRotDriftDeg: Number(rootRotDriftDeg.toFixed(1)),
      rootPosDrift: Number(rootPosDrift.toFixed(3)),
      maxRotDriftDeg: Number(maxRotDriftDeg.toFixed(1)),
      worstRotTrack,
    };
  }

  return reports;
}

function useGunAsset(url: string) {
  const { gl } = useThree();
  const ktx2LoaderRef = useRef<KTX2Loader | null>(null);
  const loggedBoundsRef = useRef(false);

  const gltf = useGLTF(url, true, true, (loader) => {
    loader.setMeshoptDecoder?.(MeshoptDecoder);
    if (!ktx2LoaderRef.current) {
      ktx2LoaderRef.current = new KTX2Loader()
        .setTranscoderPath('/basis/')
        .detectSupport(gl);
    }
    (loader as unknown as { setKTX2Loader?: (l: KTX2Loader) => void }).setKTX2Loader?.(
      ktx2LoaderRef.current
    );
  });

  useEffect(() => {
    return () => {
      ktx2LoaderRef.current?.dispose();
      ktx2LoaderRef.current = null;
    };
  }, []);

  return useMemo(() => {
    const s = clone(gltf.scene);
    s.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
      }
    });

    if (!loggedBoundsRef.current) {
      loggedBoundsRef.current = true;
      const box = new THREE.Box3().setFromObject(s);
      const size = box.getSize(new THREE.Vector3());
      console.log('[M4A1] raw bounding box size:', {
        x: Number(size.x.toFixed(4)),
        y: Number(size.y.toFixed(4)),
        z: Number(size.z.toFixed(4)),
      });
    }

    return s;
  }, [gltf.scene]);
}

function MuzzleFlash({ active }: { active: boolean }) {
  return (
    <group position={[0, 0.04, 0.58]} visible={active}>
      <mesh>
        <coneGeometry args={[0.08, 0.28, 8]} />
        <meshBasicMaterial color="#fde047" transparent opacity={0.9} depthWrite={false} />
      </mesh>
      <pointLight color="#fb923c" intensity={8} distance={5} decay={2} />
    </group>
  );
}

function EquippedGun({
  url,
  parentObject,
  visible,
  shotSignal,
  socketTransform,
  debugSocket = true,
}: {
  url: string;
  parentObject: THREE.Object3D | null;
  visible: boolean;
  shotSignal: ShotSignal;
  socketTransform: GunSocketTransform;
  debugSocket?: boolean;
}) {
  const gunScene = useGunAsset(url);
  const gunGroupRef = useRef<THREE.Group>(null);
  const recoilRef = useRef(0);
  const flashTimerRef = useRef(0);
  const lastShotIdRef = useRef(0);
  const [flashOn, setFlashOn] = useState(false);
  const [mountedTick, setMountedTick] = useState(0);

  useEffect(() => {
    gunScene.scale.setScalar(socketTransform.scale);
    gunScene.position.set(socketTransform.pos[0], socketTransform.pos[1], socketTransform.pos[2]);
    gunScene.rotation.set(socketTransform.rot[0], socketTransform.rot[1], socketTransform.rot[2]);
  }, [gunScene, socketTransform]);

  useEffect(() => {
    const group = gunGroupRef.current;
    if (!parentObject || !group) return;
    parentObject.add(group);
    setMountedTick((t) => t + 1);
    return () => {
      parentObject.remove(group);
    };
  }, [parentObject, visible]);

  useEffect(() => {
    if (gunGroupRef.current) {
      gunGroupRef.current.visible = visible;
    }
  }, [visible, mountedTick]);

  useEffect(() => {
    if (shotSignal.id > 0 && shotSignal.id !== lastShotIdRef.current) {
      lastShotIdRef.current = shotSignal.id;
      recoilRef.current = 0.14;
      flashTimerRef.current = 0.055;
      setFlashOn(true);
    }
  }, [shotSignal]);

  useFrame((_, rawDelta) => {
    const group = gunGroupRef.current;
    if (!group) return;
    const dt = Math.min(rawDelta, 0.05);

    recoilRef.current = THREE.MathUtils.lerp(recoilRef.current, 0, Math.min(1, dt * 18));
    group.position.set(0, 0, -recoilRef.current);
    group.rotation.set(-recoilRef.current * 1.4, 0, 0);

    if (flashTimerRef.current > 0) {
      flashTimerRef.current -= dt;
      if (flashTimerRef.current <= 0) {
        setFlashOn(false);
      }
    }
  });

  return (
    <group ref={gunGroupRef} visible={visible}>
      {debugSocket && (
        <mesh>
          <sphereGeometry args={[0.035, 8, 8]} />
          <meshBasicMaterial color="#22c55e" />
        </mesh>
      )}
      <primitive object={gunScene} />
      <MuzzleFlash active={flashOn && visible} />
    </group>
  );
}

function FirstPersonGunViewmodel({
  url,
  visible,
  ads,
  shotSignal,
}: {
  url: string;
  visible: boolean;
  ads: boolean;
  shotSignal: ShotSignal;
}) {
  const { camera } = useThree();
  const gunScene = useGunAsset(url);
  const viewmodelRef = useRef<THREE.Group>(null);
  const recoilPosRef = useRef(0);
  const recoilPitchRef = useRef(0);
  const flashTimerRef = useRef(0);
  const lastShotIdRef = useRef(0);
  const [flashOn, setFlashOn] = useState(false);

  useEffect(() => {
    const group = viewmodelRef.current;
    if (!group) return;
    camera.add(group);
    return () => {
      camera.remove(group);
    };
  }, [camera]);

  useEffect(() => {
    gunScene.scale.setScalar(0.32);
    gunScene.position.set(0, 0, 0);
    gunScene.rotation.set(0.04, -Math.PI / 2 + 0.05, 0);
  }, [gunScene]);

  useEffect(() => {
    if (shotSignal.id > 0 && shotSignal.id !== lastShotIdRef.current) {
      lastShotIdRef.current = shotSignal.id;
      recoilPosRef.current = 0.09;
      recoilPitchRef.current = 0.11;
      flashTimerRef.current = 0.05;
      setFlashOn(true);
    }
  }, [shotSignal]);

  useFrame((_, rawDelta) => {
    const group = viewmodelRef.current;
    if (!group) return;
    const dt = Math.min(rawDelta, 0.05);

    const targetX = ads ? 0 : 0.24;
    const targetY = ads ? -0.145 : -0.22;
    const targetZ = ads ? -0.44 : -0.52;

    recoilPosRef.current = THREE.MathUtils.lerp(recoilPosRef.current, 0, Math.min(1, dt * 18));
    recoilPitchRef.current = THREE.MathUtils.lerp(recoilPitchRef.current, 0, Math.min(1, dt * 18));

    group.position.x = THREE.MathUtils.lerp(group.position.x, targetX, Math.min(1, dt * 14));
    group.position.y = THREE.MathUtils.lerp(group.position.y, targetY, Math.min(1, dt * 14));
    group.position.z = THREE.MathUtils.lerp(
      group.position.z,
      targetZ + recoilPosRef.current,
      Math.min(1, dt * 18)
    );
    group.rotation.set(recoilPitchRef.current, 0, 0);

    if (flashTimerRef.current > 0) {
      flashTimerRef.current -= dt;
      if (flashTimerRef.current <= 0) {
        setFlashOn(false);
      }
    }
  });

  return (
    <group ref={viewmodelRef} visible={visible}>
      <primitive object={gunScene} />
      <MuzzleFlash active={flashOn && visible} />
    </group>
  );
}

function HitMarker({ point }: { point: THREE.Vector3 | null }) {
  if (!point) return null;
  return (
    <mesh position={[point.x, point.y, point.z]}>
      <sphereGeometry args={[0.08, 10, 10]} />
      <meshBasicMaterial color="#f97316" />
    </mesh>
  );
}

function GlbCharacter({
  url,
  mode,
  showBones,
  debugSocket,
  visible,
  hasGun,
  shotSignal,
  socketTransform,
  anchorRef,
  modelYawOffset,
  stripRootRotTracks,
  lockRootXZ,
  onActionComplete,
  onClipReports,
}: {
  url: string;
  mode: CharacterAction;
  showBones: boolean;
  debugSocket: boolean;
  visible: boolean;
  hasGun: boolean;
  shotSignal: ShotSignal;
  socketTransform: GunSocketTransform;
  anchorRef: React.RefObject<THREE.Group | null>;
  modelYawOffset: number;
  stripRootRotTracks: boolean;
  lockRootXZ: boolean;
  onActionComplete: () => void;
  onClipReports: (reports: Record<string, ClipDriftReport>) => void;
}) {
  const gltf = useGLTF(url, true, true, configureCharacterLoader);
  const prevActionRef = useRef<string | null>(null);
  const helperRef = useRef<THREE.SkeletonHelper | null>(null);
  const fallbackSocketRef = useRef<THREE.Group>(null);
  const loggedBonesRef = useRef(false);

  const { clonedScene, clips, availableNames, rightHandBone, driftReports } = useMemo(() => {
    const scene = clone(gltf.scene);
    const reports = compareClipsStartToEnd(gltf.animations);

    const processedClips = gltf.animations.map((clip) => {
      if (!stripRootRotTracks && !lockRootXZ) return clip;
      const nextClip = clip.clone();
      nextClip.tracks = nextClip.tracks.filter((track) => {
        const isRoot = /(hips|pelvis|root|node_?2|^2\b)/i.test(track.name);
        if (!isRoot) return true;
        if (stripRootRotTracks && track instanceof THREE.QuaternionKeyframeTrack) return false;
        if (lockRootXZ && track instanceof THREE.VectorKeyframeTrack && /position/i.test(track.name)) {
          return false;
        }
        return true;
      });
      return nextClip;
    });

    return {
      clonedScene: scene,
      clips: processedClips,
      availableNames: processedClips.map((c) => c.name),
      rightHandBone: findRightHandBone(scene),
      driftReports: reports,
    };
  }, [gltf.scene, gltf.animations, stripRootRotTracks, lockRootXZ]);

  useEffect(() => {
    if (loggedBonesRef.current) return;
    loggedBonesRef.current = true;
    const boneNames: string[] = [];
    clonedScene.traverse((obj) => {
      if ((obj as THREE.Bone).isBone) {
        boneNames.push(obj.name);
      }
    });
    console.log('[GlbCharacter] bones:', boneNames);
    console.log('[GlbCharacter] matched right hand bone:', rightHandBone?.name ?? 'FALLBACK SOCKET');
  }, [clonedScene, rightHandBone]);

  useEffect(() => {
    onClipReports(driftReports);
  }, [driftReports, onClipReports]);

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
    const onFinished = (e: { action: THREE.AnimationAction }) => {
      const finishedName = e.action.getClip().name as CharacterAction;
      if (ONE_SHOT_ACTIONS.has(finishedName)) {
        onActionComplete();
      }
    };
    mixer.addEventListener('finished', onFinished);
    return () => mixer.removeEventListener('finished', onFinished);
  }, [mixer, onActionComplete]);

  useEffect(() => {
    const fallbackStance = actions['combat_guard'] ? 'combat_guard' : availableNames[0];
    const targetName = actions[mode] ? mode : fallbackStance;
    if (!targetName) return;

    const next = actions[targetName];
    if (!next) return;

    const isOneShot = ONE_SHOT_ACTIONS.has(targetName as CharacterAction);
    next.setLoop(isOneShot ? THREE.LoopOnce : THREE.LoopRepeat, isOneShot ? 1 : Infinity);
    next.clampWhenFinished = isOneShot;
    next.reset().setEffectiveTimeScale(1).setEffectiveWeight(1).play();

    const prevName = prevActionRef.current;
    if (prevName && prevName !== targetName && actions[prevName]) {
      actions[prevName]!.crossFadeTo(next, 0.14, true);
    }
    prevActionRef.current = targetName;
  }, [mode, actions, availableNames]);

  useFrame((_, delta) => {
    mixer.update(Math.min(delta, 0.05));

    if (lockRootXZ) {
      clonedScene.traverse((obj) => {
        if ((obj as THREE.Bone).isBone && /(hips|pelvis|root)/i.test(obj.name)) {
          obj.position.x = 0;
          obj.position.z = 0;
        }
      });
    }

    helperRef.current?.update();
  });

  const gunParent = rightHandBone ?? fallbackSocketRef.current;

  return (
    <group ref={anchorRef} position={SPAWN_POS} visible={visible}>
      <group rotation={[0, modelYawOffset, 0]}>
        <primitive object={clonedScene} />
      </group>
      {!rightHandBone && (
        <group ref={fallbackSocketRef} position={[0.45, 1.15, 0.25]} />
      )}
      <EquippedGun
        url={GUN_URL}
        parentObject={gunParent}
        visible={hasGun && visible}
        shotSignal={shotSignal}
        socketTransform={socketTransform}
        debugSocket={debugSocket}
      />
    </group>
  );
}

function WalkRig({
  anchorRef,
  colliders,
  cameraMode,
  setCameraMode,
  mode,
  setMode,
  hasGun,
  ads,
  setAds,
  onFireShot,
  onReload,
  onTelemetry,
}: {
  anchorRef: React.RefObject<THREE.Group | null>;
  colliders: THREE.Mesh[];
  cameraMode: CameraMode;
  setCameraMode: React.Dispatch<React.SetStateAction<CameraMode>>;
  mode: CharacterAction;
  setMode: React.Dispatch<React.SetStateAction<CharacterAction>>;
  hasGun: boolean;
  ads: boolean;
  setAds: React.Dispatch<React.SetStateAction<boolean>>;
  onFireShot: (hitPoint: THREE.Vector3 | null, hitMeshName: string | null) => void;
  onReload: () => void;
  onTelemetry: (info: { x: number; y: number; z: number; floorY: number; yawDeg: number }) => void;
}) {
  const { camera, gl } = useThree();
  const keysRef = useRef(new Set<string>());
  const yawRef = useRef(0);
  const pitchRef = useRef(0.12);
  const facingYawRef = useRef(0);
  const floorYRef = useRef(SPAWN_POS[1]);
  const raycasterRef = useRef(new THREE.Raycaster());
  const shotRaycasterRef = useRef(new THREE.Raycaster());
  const stanceModeRef = useRef<CharacterAction>('combat_guard');
  const modeRef = useRef<CharacterAction>(mode);
  modeRef.current = mode;
  const hasGunRef = useRef(hasGun);
  hasGunRef.current = hasGun;

  const isDraggingRef = useRef(false);
  const isFiringHeldRef = useRef(false);
  const lastShotTimeRef = useRef(0);
  const lastPointerRef = useRef({ x: 0, y: 0 });
  const lastLockExitRef = useRef(0);
  const lockPendingRef = useRef(false);
  const pivotRef = useRef(new THREE.Vector3());

  useEffect(() => {
    if (!ONE_SHOT_ACTIONS.has(mode) && mode !== 'run') {
      stanceModeRef.current = mode;
    }
  }, [mode]);

  const fireOnce = useCallback(() => {
    if (!hasGunRef.current) return;
    const now = performance.now();
    if (now - lastShotTimeRef.current < FIRE_COOLDOWN_MS) return;
    lastShotTimeRef.current = now;

    const ray = shotRaycasterRef.current;
    const origin = new THREE.Vector3();
    const dir = new THREE.Vector3(0, 0, -1);
    camera.getWorldPosition(origin);
    dir.applyQuaternion(camera.quaternion).normalize();
    ray.set(origin, dir);
    ray.far = 120;

    const hits = colliders.length > 0 ? ray.intersectObjects(colliders, false) : [];
    const firstHit = hits[0];
    if (firstHit) {
      onFireShot(firstHit.point.clone(), firstHit.object.name || 'collider');
    } else {
      onFireShot(null, null);
    }

    if (modeRef.current !== 'run') {
      setMode('press_trigger');
    }
  }, [camera, colliders, onFireShot, setMode]);

  useEffect(() => {
    const dom = gl.domElement;

    const requestSafePointerLock = () => {
      if (document.pointerLockElement === dom || lockPendingRef.current) return;
      if (performance.now() - lastLockExitRef.current < 1300) return;

      lockPendingRef.current = true;
      try {
        const maybePromise = dom.requestPointerLock?.() as unknown as Promise<void> | undefined;
        if (maybePromise && typeof maybePromise.catch === 'function') {
          maybePromise.catch(() => {}).finally(() => {
            lockPendingRef.current = false;
          });
        } else {
          lockPendingRef.current = false;
        }
      } catch {
        lockPendingRef.current = false;
      }
    };

    const onPointerLockChange = () => {
      lockPendingRef.current = false;
      if (document.pointerLockElement !== dom) {
        lastLockExitRef.current = performance.now();
        isDraggingRef.current = false;
        isFiringHeldRef.current = false;
      }
    };

    const onPointerLockError = () => {
      lockPendingRef.current = false;
      isDraggingRef.current = false;
      isFiringHeldRef.current = false;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if ((e.code === 'ShiftLeft' || e.code === 'ShiftRight') && !e.repeat) {
        setCameraMode((prev) => (prev === 'first' ? 'third' : 'first'));
      } else if (!e.repeat) {
        if (e.key === '1') setCameraMode('first');
        if (e.key === '2') setCameraMode('third');
        if (e.key === '3') setCameraMode('overview');
        if (e.code === 'KeyF') setMode('jab');
        if (e.code === 'KeyG') setMode('hook_punch');
        if (e.code === 'KeyR') setMode('uppercut');
        if (e.code === 'KeyK') setMode('kick');
        if (e.code === 'KeyQ') setMode('front_kick');
        if (e.code === 'KeyE') setMode('roundhouse_kick');
        if (e.code === 'KeyV') setMode('knee_strike');
        if (e.code === 'KeyB') setMode('block_guard');
        if (e.code === 'KeyX') onReload();
        if (e.code === 'KeyC') setAds((prev) => !prev);
        if (e.code === 'Space') {
          e.preventDefault();
          isFiringHeldRef.current = true;
          fireOnce();
        }
      }
      keysRef.current.add(e.code);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      keysRef.current.delete(e.code);
      if (e.code === 'Space') {
        isFiringHeldRef.current = false;
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (cameraMode === 'overview') return;

      if (e.button === 2) {
        setAds((prev) => !prev);
        return;
      }

      if (e.button !== 0) return;
      isDraggingRef.current = true;
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
      requestSafePointerLock();

      if (hasGunRef.current) {
        isFiringHeldRef.current = true;
        fireOnce();
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (e.button === 0) {
        isDraggingRef.current = false;
        isFiringHeldRef.current = false;
      }
    };

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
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

      const sensitivity = ads ? 0.0014 : 0.0026;
      yawRef.current -= dx * sensitivity;
      pitchRef.current = THREE.MathUtils.clamp(
        pitchRef.current - dy * sensitivity,
        -Math.PI * 0.45,
        Math.PI * 0.45
      );
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    dom.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointerup', onPointerUp);
    dom.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('pointermove', onPointerMove);
    document.addEventListener('pointerlockchange', onPointerLockChange);
    document.addEventListener('pointerlockerror', onPointerLockError);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      dom.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerUp);
      dom.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('pointerlockchange', onPointerLockChange);
      document.removeEventListener('pointerlockerror', onPointerLockError);
    };
  }, [ads, cameraMode, fireOnce, gl.domElement, onReload, setAds, setCameraMode, setMode]);

  useFrame((_, rawDelta) => {
    const anchor = anchorRef.current;
    if (!anchor) return;

    const dt = Math.min(rawDelta, 0.05);
    const keys = keysRef.current;

    if (isFiringHeldRef.current && hasGunRef.current) {
      fireOnce();
    }

    let forward = 0;
    let strafe = 0;
    if (keys.has('KeyW') || keys.has('ArrowUp')) forward += 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) forward -= 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) strafe += 1;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) strafe -= 1;

    const moving = forward !== 0 || strafe !== 0;
    const speed = ads ? 2.4 : 4.2;

    if (moving) {
      const fwdVec = new THREE.Vector3(-Math.sin(yawRef.current), 0, -Math.cos(yawRef.current));
      const rightVec = new THREE.Vector3(Math.cos(yawRef.current), 0, -Math.sin(yawRef.current));
      const moveVec = new THREE.Vector3()
        .addScaledVector(fwdVec, forward)
        .addScaledVector(rightVec, strafe)
        .normalize()
        .multiplyScalar(speed * dt);

      anchor.position.x += moveVec.x;
      anchor.position.z += moveVec.z;

      facingYawRef.current = ads ? yawRef.current : Math.atan2(-moveVec.x, -moveVec.z);

      if (!ONE_SHOT_ACTIONS.has(modeRef.current) && modeRef.current !== 'run') {
        setMode('run');
      }
    } else {
      if (ads) {
        facingYawRef.current = yawRef.current;
      }
      if (modeRef.current === 'run') {
        setMode(stanceModeRef.current);
      }
    }

    anchor.rotation.y = facingYawRef.current;

    if (colliders.length > 0) {
      const ray = raycasterRef.current;
      ray.set(
        new THREE.Vector3(anchor.position.x, anchor.position.y + 1.5, anchor.position.z),
        new THREE.Vector3(0, -1, 0)
      );
      ray.far = 4.0;
      const hits = ray.intersectObjects(colliders, false);
      const floorHit = hits.find((h) => h.face && h.face.normal.y > 0.7);
      if (floorHit) {
        floorYRef.current = THREE.MathUtils.lerp(floorYRef.current, floorHit.point.y, 0.35);
      }
    }
    anchor.position.y = floorYRef.current;

    const perspCam = camera as THREE.PerspectiveCamera;
    const targetFov = ads && hasGunRef.current ? 32 : 45;
    if (Math.abs(perspCam.fov - targetFov) > 0.1) {
      perspCam.fov = THREE.MathUtils.lerp(perspCam.fov, targetFov, Math.min(1, dt * 14));
      perspCam.updateProjectionMatrix();
    }

    if (cameraMode === 'first') {
      camera.position.set(anchor.position.x, anchor.position.y + 1.65, anchor.position.z);
      camera.quaternion.setFromEuler(new THREE.Euler(pitchRef.current, yawRef.current, 0, 'YXZ'));
    } else if (cameraMode === 'third') {
      const pivot = pivotRef.current.set(
        anchor.position.x,
        anchor.position.y + 1.45,
        anchor.position.z
      );
      const distance = ads ? 2.1 : 3.2;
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

    onTelemetry({
      x: Number(anchor.position.x.toFixed(2)),
      y: Number(anchor.position.y.toFixed(2)),
      z: Number(anchor.position.z.toFixed(2)),
      floorY: Number(floorYRef.current.toFixed(2)),
      yawDeg: Math.round(THREE.MathUtils.radToDeg(facingYawRef.current)),
    });
  });

  return null;
}

export function App() {
  const [mode, setMode] = useState<CharacterAction>('combat_guard');
  const [cameraMode, setCameraMode] = useState<CameraMode>('third');
  const [showBones, setShowBones] = useState(false);
  const [debugSocket, setDebugSocket] = useState(true);
  const [showSocketTuner, setShowSocketTuner] = useState(true);
  const [socketTransform, setSocketTransform] = useState<GunSocketTransform>(DEFAULT_GUN_SOCKET);
  const [hasGun, setHasGun] = useState(false);
  const [pickupPending, setPickupPending] = useState(false);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [modelYawOffset, setModelYawOffset] = useState(0);
  const [stripRootRotTracks, setStripRootRotTracks] = useState(false);
  const [lockRootXZ, setLockRootXZ] = useState(true);
  const [colliders, setColliders] = useState<THREE.Mesh[]>([]);
  const [telemetry, setTelemetry] = useState({ x: 0, y: 0, z: 0, floorY: 0, yawDeg: 0 });
  const [clipReports, setClipReports] = useState<Record<string, ClipDriftReport>>({});
  const [shotSignal, setShotSignal] = useState<ShotSignal>({ id: 0, time: 0 });
  const [hitPoint, setHitPoint] = useState<THREE.Vector3 | null>(null);
  const [weapon, setWeapon] = useState<WeaponState>({
    ammo: MAG_SIZE,
    magSize: MAG_SIZE,
    reserve: 120,
    reloading: false,
    ads: false,
    lastHit: 'none',
  });

  const reloadTimerRef = useRef<number | null>(null);
  const bannerTimerRef = useRef<number | null>(null);
  const anchorRef = useRef<THREE.Group>(null);

  const nudgePos = useCallback((axis: 0 | 1 | 2, delta: number) => {
    setSocketTransform((prev) => {
      const pos: [number, number, number] = [...prev.pos] as [number, number, number];
      pos[axis] = Number((pos[axis] + delta).toFixed(3));
      return { ...prev, pos };
    });
  }, []);

  const nudgeRot = useCallback((axis: 0 | 1 | 2, deltaDeg: number) => {
    setSocketTransform((prev) => {
      const rot: [number, number, number] = [...prev.rot] as [number, number, number];
      rot[axis] = Number((rot[axis] + THREE.MathUtils.degToRad(deltaDeg)).toFixed(4));
      return { ...prev, rot };
    });
  }, []);

  const showBanner = useCallback((msg: string) => {
    setStatusBanner(msg);
    if (bannerTimerRef.current) window.clearTimeout(bannerTimerRef.current);
    bannerTimerRef.current = window.setTimeout(() => setStatusBanner(null), 2200);
  }, []);

  const handleCollidersReady = useCallback((meshes: THREE.Mesh[]) => {
    setColliders(meshes);
  }, []);

  const startPickupGun = useCallback(() => {
    setPickupPending(true);
    setMode('pick_up_gun');
    showBanner('Picking up M4A1...');
  }, [showBanner]);

  const handleActionComplete = useCallback(() => {
    setMode((prev) => {
      if (prev === 'pick_up_gun') {
        setPickupPending(false);
        setHasGun(true);
        showBanner('M4A1 Equipped — Firing Enabled');
      }
      return ONE_SHOT_ACTIONS.has(prev) ? 'combat_guard' : prev;
    });
  }, [showBanner]);

  const toggleEquipGun = useCallback(() => {
    setHasGun((prev) => {
      const next = !prev;
      setPickupPending(false);
      showBanner(next ? 'M4A1 Equipped — Firing Enabled' : 'M4A1 Holstered');
      return next;
    });
  }, [showBanner]);

  const triggerReload = useCallback(() => {
    setWeapon((prev) => {
      if (prev.reloading || prev.ammo >= prev.magSize || prev.reserve <= 0) return prev;
      if (reloadTimerRef.current) window.clearTimeout(reloadTimerRef.current);
      reloadTimerRef.current = window.setTimeout(() => {
        setWeapon((curr) => {
          const needed = curr.magSize - curr.ammo;
          const transfer = Math.min(needed, curr.reserve);
          return {
            ...curr,
            ammo: curr.ammo + transfer,
            reserve: curr.reserve - transfer,
            reloading: false,
          };
        });
      }, 1100);
      return { ...prev, reloading: true };
    });
  }, []);

  useEffect(() => {
    return () => {
      if (reloadTimerRef.current) window.clearTimeout(reloadTimerRef.current);
      if (bannerTimerRef.current) window.clearTimeout(bannerTimerRef.current);
    };
  }, []);

  const handleFireShot = useCallback(
    (point: THREE.Vector3 | null, hitMeshName: string | null) => {
      setWeapon((prev) => {
        if (prev.reloading) return prev;
        if (prev.ammo <= 0) {
          return { ...prev, lastHit: 'EMPTY (press X to reload)' };
        }
        setShotSignal((s) => ({ id: s.id + 1, time: performance.now() }));
        if (point) {
          setHitPoint(point);
        }
        return {
          ...prev,
          ammo: prev.ammo - 1,
          lastHit: hitMeshName ? `${hitMeshName} (${point?.x.toFixed(1)}, ${point?.z.toFixed(1)})` : 'miss',
        };
      });
    },
    []
  );

  const setAds = useCallback((updater: React.SetStateAction<boolean>) => {
    setWeapon((prev) => ({
      ...prev,
      ads: typeof updater === 'function' ? updater(prev.ads) : updater,
    }));
  }, []);

  const activeReport = clipReports[mode];

  return (
    <div style={{ position: 'relative', width: '100vw', height: '100vh', background: '#12151c' }}>
      {statusBanner && (
        <div
          style={{
            position: 'fixed',
            top: 16,
            right: 16,
            zIndex: 20,
            padding: '10px 14px',
            borderRadius: 8,
            background: hasGun ? 'rgba(22, 101, 52, 0.94)' : 'rgba(30, 41, 59, 0.94)',
            border: '1px solid rgba(255,255,255,0.22)',
            color: '#f8fafc',
            fontWeight: 600,
            fontSize: 13,
          }}
        >
          {statusBanner}
        </div>
      )}

      {hasGun && cameraMode !== 'overview' && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            pointerEvents: 'none',
            zIndex: 9,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <div
            style={{
              width: weapon.ads ? 10 : 22,
              height: weapon.ads ? 10 : 22,
              border: '1.5px solid rgba(250, 204, 21, 0.9)',
              borderRadius: '50%',
              boxShadow: '0 0 0 1px rgba(0,0,0,0.45)',
            }}
          />
        </div>
      )}

      {showSocketTuner && (
        <div
          style={{
            position: 'fixed',
            bottom: 196,
            right: 16,
            zIndex: 15,
            width: 280,
            padding: 10,
            borderRadius: 10,
            background: 'rgba(15, 23, 42, 0.92)',
            border: '1px solid rgba(148, 163, 184, 0.35)',
            color: '#e2e8f0',
            fontSize: 11,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>RightHand_49 Grip Tuner</strong>
            <button
              onClick={() => setSocketTransform(DEFAULT_GUN_SOCKET)}
              style={{ padding: '2px 6px', borderRadius: 4, background: '#334155', color: '#fff', border: 'none', cursor: 'pointer' }}
            >
              Reset
            </button>
          </div>
          <div>
            Pos: ({socketTransform.pos.join(', ')}) · Scale: {socketTransform.scale}
          </div>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            <button onClick={() => nudgePos(0, -0.03)}>X-</button>
            <button onClick={() => nudgePos(0, 0.03)}>X+</button>
            <button onClick={() => nudgePos(1, -0.03)}>Y-</button>
            <button onClick={() => nudgePos(1, 0.03)}>Y+</button>
            <button onClick={() => nudgePos(2, -0.03)}>Z-</button>
            <button onClick={() => nudgePos(2, 0.03)}>Z+</button>
            <button onClick={() => setSocketTransform((p) => ({ ...p, scale: Number(Math.max(0.05, p.scale - 0.08).toFixed(2)) }))}>S-</button>
            <button onClick={() => setSocketTransform((p) => ({ ...p, scale: Number((p.scale + 0.08).toFixed(2)) }))}>S+</button>
          </div>
          <div>
            Rot°: ({socketTransform.rot.map((r) => Math.round(THREE.MathUtils.radToDeg(r))).join(', ')})
          </div>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            <button onClick={() => nudgeRot(0, -30)}>Rx-30</button>
            <button onClick={() => nudgeRot(0, 30)}>Rx+30</button>
            <button onClick={() => nudgeRot(1, -30)}>Ry-30</button>
            <button onClick={() => nudgeRot(1, 30)}>Ry+30</button>
            <button onClick={() => nudgeRot(2, -30)}>Rz-30</button>
            <button onClick={() => nudgeRot(2, 30)}>Rz+30</button>
          </div>
        </div>
      )}

      <div
        style={{
          position: 'fixed',
          bottom: 16,
          right: 16,
          zIndex: 15,
          minWidth: 270,
          padding: 12,
          borderRadius: 10,
          background: 'rgba(15, 23, 42, 0.92)',
          border: hasGun ? '1px solid rgba(34, 197, 94, 0.6)' : '1px solid rgba(255,255,255,0.16)',
          color: '#f8fafc',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <strong style={{ fontSize: 13 }}>M4A1 Rifle</strong>
          <span
            style={{
              padding: '2px 8px',
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 700,
              background: hasGun ? '#166534' : pickupPending ? '#92400e' : '#334155',
            }}
          >
            {hasGun ? 'EQUIPPED' : pickupPending ? 'PICKING UP...' : 'HOLSTERED'}
          </span>
        </div>

        <div style={{ fontSize: 12, color: '#fde047' }}>
          Ammo: <strong>{weapon.reloading ? 'RELOADING...' : `${weapon.ammo} / ${weapon.reserve}`}</strong>{' '}
          · ADS: <strong>{weapon.ads ? 'ON' : 'OFF'}</strong>
        </div>
        <div style={{ fontSize: 11, color: '#cbd5e1' }}>Last Hit: {weapon.lastHit}</div>

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            onClick={toggleEquipGun}
            style={{
              flex: 1,
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid rgba(255,255,255,0.2)',
              background: hasGun ? '#7f1d1d' : '#166534',
              color: '#fff',
              cursor: 'pointer',
              fontSize: 12,
            }}
          >
            {hasGun ? 'Holster M4A1' : 'Equip M4A1'}
          </button>

          <button
            onClick={startPickupGun}
            disabled={pickupPending}
            style={{
              flex: 1,
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid rgba(255,255,255,0.2)',
              background: '#b45309',
              color: '#fff',
              cursor: pickupPending ? 'wait' : 'pointer',
              fontSize: 12,
            }}
          >
            Pick Up Gun
          </button>

          <button
            onClick={triggerReload}
            disabled={!hasGun || weapon.reloading}
            style={{
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid rgba(255,255,255,0.2)',
              background: '#1e3a8a',
              color: '#fff',
              cursor: !hasGun || weapon.reloading ? 'not-allowed' : 'pointer',
              fontSize: 12,
            }}
          >
            Reload (X)
          </button>

          <button
            onClick={() => handleFireShot(null, hasGun ? 'manual-test' : 'equip M4A1 first')}
            disabled={!hasGun}
            style={{
              padding: '6px 10px',
              borderRadius: 6,
              border: '1px solid rgba(255,255,255,0.2)',
              background: hasGun ? '#dc2626' : '#334155',
              color: '#fff',
              cursor: hasGun ? 'pointer' : 'not-allowed',
              fontSize: 12,
            }}
          >
            Fire
          </button>
        </div>
      </div>

      <div
        style={{
          position: 'fixed',
          top: 16,
          left: 16,
          zIndex: 10,
          display: 'flex',
          gap: 8,
          flexWrap: 'wrap',
          maxWidth: 640,
          padding: 10,
          borderRadius: 8,
          background: 'rgba(17, 19, 24, 0.88)',
          border: '1px solid rgba(255,255,255,0.14)',
        }}
      >
        <div style={{ width: '100%', color: '#cbd5e1', fontSize: 12 }}>
          Cam: <strong>{cameraMode}</strong> (Shift = 1st/3rd, 1/2/3 = views, LMB/Space = fire,
          RMB/C = ADS, X = reload) · Pos: ({telemetry.x}, {telemetry.y}, {telemetry.z}) · Yaw:{' '}
          <strong>{telemetry.yawDeg}°</strong>
        </div>

        {activeReport && (
          <div style={{ width: '100%', color: '#93c5fd', fontSize: 12 }}>
            Clip <strong>{activeReport.clipName}</strong> ({activeReport.duration}s) · Max rot
            drift: <strong>{activeReport.maxRotDriftDeg}°</strong>
          </div>
        )}

        {ACTIONS.map((m) => {
          const report = clipReports[m];
          const drifts = report ? report.maxRotDriftDeg > DRIFT_THRESHOLD_DEG : false;
          return (
            <button
              key={m}
              onClick={() => {
                if (m === 'pick_up_gun') {
                  startPickupGun();
                } else {
                  setMode(m);
                }
              }}
              style={{
                padding: '6px 10px',
                borderRadius: 6,
                border: drifts
                  ? '1px solid rgba(251, 191, 36, 0.75)'
                  : '1px solid rgba(255,255,255,0.2)',
                background: mode === m ? '#f8fafc' : '#1e2430',
                color: mode === m ? '#111318' : '#e5e7eb',
                fontWeight: mode === m ? 600 : 400,
                cursor: 'pointer',
              }}
            >
              {m}
            </button>
          );
        })}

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
          onClick={() => setDebugSocket((v) => !v)}
          style={{
            padding: '6px 10px',
            borderRadius: 6,
            border: '1px solid rgba(255,255,255,0.25)',
            background: debugSocket ? '#14532d' : '#141820',
            color: '#f8fafc',
            cursor: 'pointer',
          }}
        >
          {debugSocket ? 'Socket Dot: ON' : 'Socket Dot: OFF'}
        </button>

        <button
          onClick={() => setShowSocketTuner((v) => !v)}
          style={{
            padding: '6px 10px',
            borderRadius: 6,
            border: '1px solid rgba(255,255,255,0.25)',
            background: showSocketTuner ? '#0f766e' : '#141820',
            color: '#f8fafc',
            cursor: 'pointer',
          }}
        >
          {showSocketTuner ? 'Grip Tuner: ON' : 'Grip Tuner: OFF'}
        </button>

        <button
          onClick={() => setModelYawOffset((prev) => (prev + Math.PI / 2) % (Math.PI * 2))}
          style={{
            padding: '6px 10px',
            borderRadius: 6,
            border: '1px solid rgba(255,255,255,0.25)',
            background: '#1e293b',
            color: '#f8fafc',
            cursor: 'pointer',
          }}
        >
          Yaw Offset: {Math.round(THREE.MathUtils.radToDeg(modelYawOffset))}°
        </button>

        <button
          onClick={() => setStripRootRotTracks((v) => !v)}
          style={{
            padding: '6px 10px',
            borderRadius: 6,
            border: '1px solid rgba(255,255,255,0.25)',
            background: stripRootRotTracks ? '#7c2d12' : '#141820',
            color: '#f8fafc',
            cursor: 'pointer',
          }}
        >
          {stripRootRotTracks ? 'Root Rot: Stripped' : 'Strip Root Rot'}
        </button>

        <button
          onClick={() => setLockRootXZ((v) => !v)}
          style={{
            padding: '6px 10px',
            borderRadius: 6,
            border: '1px solid rgba(255,255,255,0.25)',
            background: lockRootXZ ? '#1d4ed8' : '#141820',
            color: '#f8fafc',
            cursor: 'pointer',
          }}
        >
          {lockRootXZ ? 'Root XZ: Locked' : 'Lock Root XZ'}
        </button>
      </div>

      <Canvas shadows dpr={[1, 2]} camera={{ position: [1.8, 1.45, 2.5], fov: 45 }}>
        <Suspense fallback={null}>
          <EnvironmentStage onCollidersReady={handleCollidersReady} />
          <HitMarker point={hitPoint} />
          <GlbCharacter
            url={CHARACTER_URL}
            mode={mode}
            showBones={showBones}
            debugSocket={debugSocket}
            visible={cameraMode === 'third'}
            hasGun={hasGun}
            shotSignal={shotSignal}
            socketTransform={socketTransform}
            anchorRef={anchorRef}
            modelYawOffset={modelYawOffset}
            stripRootRotTracks={stripRootRotTracks}
            lockRootXZ={lockRootXZ}
            onActionComplete={handleActionComplete}
            onClipReports={setClipReports}
          />
          <FirstPersonGunViewmodel
            url={GUN_URL}
            visible={hasGun && cameraMode === 'first'}
            ads={weapon.ads}
            shotSignal={shotSignal}
          />
          <WalkRig
            anchorRef={anchorRef}
            colliders={colliders}
            cameraMode={cameraMode}
            setCameraMode={setCameraMode}
            mode={mode}
            setMode={setMode}
            hasGun={hasGun}
            ads={weapon.ads}
            setAds={setAds}
            onFireShot={handleFireShot}
            onReload={triggerReload}
            onTelemetry={setTelemetry}
          />
        </Suspense>
      </Canvas>
    </div>
  );
}

useGLTF.preload(CHARACTER_URL, true, true, configureCharacterLoader);

export default App;