import { useEffect, useRef } from 'react';
import { useGLTF, Environment, Lightformer } from '@react-three/drei';
import { DRACOLoader } from 'three-stdlib';
import * as THREE from 'three';

const HOUSE_MODEL_URL = '/models/environment1.glb';

interface EnvironmentStageProps {
  onCollidersReady?: (meshes: THREE.Mesh[]) => void;
}

export function EnvironmentStage({ onCollidersReady }: EnvironmentStageProps) {
  const gltf = useGLTF(HOUSE_MODEL_URL, true, true, (loader) => {
    const draco = new DRACOLoader();
    draco.setDecoderPath('/draco/');
    loader.setDRACOLoader(draco as never);
  });

  const sceneRef = useRef<THREE.Group>(null);

  useEffect(() => {
    const colliders: THREE.Mesh[] = [];
    gltf.scene.traverse((obj) => {
      if ((obj as THREE.InstancedMesh).isInstancedMesh) return;
      if (!(obj as THREE.Mesh).isMesh) return;

      const mesh = obj as THREE.Mesh;
      const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
      const isGlass = Boolean(mat?.transparent || mat?.name?.toLowerCase().includes('glass'));
      const isLight = Boolean(
        mat?.name?.toLowerCase().includes('light') || mat?.name?.toLowerCase().includes('bulb')
      );

      mesh.castShadow = !isGlass && !isLight;
      mesh.receiveShadow = !isGlass;

      if (!isGlass && !isLight) {
        colliders.push(mesh);
      }
    });

    onCollidersReady?.(colliders);
  }, [gltf.scene, onCollidersReady]);

  return (
    <>
      <color attach="background" args={['#12151c']} />
      <fog attach="fog" args={['#12151c', 18, 55]} />

      <hemisphereLight args={['#e2e8f0', '#334155', 0.7]} />
      <directionalLight
        position={[8, 14, 10]}
        intensity={2.0}
        castShadow
        shadow-mapSize={[1024, 1024]}
      />

      <Environment resolution={128} frames={1}>
        <Lightformer
          form="rect"
          intensity={1.2}
          position={[0, 8, 0]}
          rotation={[Math.PI / 2, 0, 0]}
          scale={[16, 16, 1]}
        />
      </Environment>

      <group ref={sceneRef}>
        <primitive object={gltf.scene} />
      </group>
    </>
  );
}

useGLTF.preload(HOUSE_MODEL_URL, true, true, (loader) => {
  const draco = new DRACOLoader();
  draco.setDecoderPath('/draco/');
  loader.setDRACOLoader(draco as never);
});