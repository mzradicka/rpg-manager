/**
 * Undo/redo command stack for tactical map edits (spec Section 2.4.B).
 *
 * The stacks live in refs and every mutation bumps a revision counter. That
 * keeps `canUndo` / `canRedo` derived from the freshest data even when a
 * caller fires several `undo()` / `redo()` calls in the same tick (before
 * React has re-rendered the hook).
 */

import { useCallback, useRef, useState } from 'react';
import type {
  CreateDrawingInput,
  DrawingDTO,
  FogState,
  MapPinDTO,
  TokenDTO,
  UpsertPinInput,
  UpsertTokenInput,
} from '@rpg-manager/shared';

export type UndoableCommand =
  | { kind: 'fog'; sceneId: string; prev: FogState; next: FogState }
  | {
      kind: 'token:move';
      sceneId: string;
      tokenId: string;
      prev: { x: number; y: number };
      next: { x: number; y: number };
    }
  | {
      kind: 'token:create';
      sceneId: string;
      token: UpsertTokenInput & { id: string };
    }
  | { kind: 'token:delete'; sceneId: string; token: TokenDTO }
  | {
      kind: 'drawing:add';
      sceneId: string;
      drawing: CreateDrawingInput & { id: string };
    }
  | { kind: 'drawing:delete'; sceneId: string; drawing: DrawingDTO }
  | {
      kind: 'pin:create';
      sceneId: string;
      pin: UpsertPinInput & { id: string };
    }
  | { kind: 'pin:delete'; sceneId: string; pin: MapPinDTO };

export interface UseUndoRedoOptions {
  /** Maximum number of retained undo entries. Defaults to 100. */
  maxEntries?: number;
}

export interface UseUndoRedoResult {
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
  push(command: UndoableCommand): void;
  /** Pops the most recent command and moves it onto the redo stack. */
  undo(): UndoableCommand | undefined;
  /** Pops the most recent undone command and moves it back onto the stack. */
  redo(): UndoableCommand | undefined;
  clear(): void;
}

export function useUndoRedo(
  options: UseUndoRedoOptions = {},
): UseUndoRedoResult {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 100));
  const pastRef = useRef<UndoableCommand[]>([]);
  const futureRef = useRef<UndoableCommand[]>([]);
  const [, setRevision] = useState(0);

  const bumpRevision = useCallback(() => {
    setRevision((revision) => revision + 1);
  }, []);

  const push = useCallback(
    (command: UndoableCommand) => {
      const past = pastRef.current;
      past.push(command);
      if (past.length > maxEntries) {
        past.splice(0, past.length - maxEntries);
      }
      // A fresh edit always invalidates the redo branch.
      futureRef.current = [];
      bumpRevision();
    },
    [bumpRevision, maxEntries],
  );

  const undo = useCallback((): UndoableCommand | undefined => {
    const command = pastRef.current.pop();
    if (!command) return undefined;
    futureRef.current.push(command);
    bumpRevision();
    return command;
  }, [bumpRevision]);

  const redo = useCallback((): UndoableCommand | undefined => {
    const command = futureRef.current.pop();
    if (!command) return undefined;
    const past = pastRef.current;
    past.push(command);
    if (past.length > maxEntries) {
      past.splice(0, past.length - maxEntries);
    }
    bumpRevision();
    return command;
  }, [bumpRevision, maxEntries]);

  const clear = useCallback(() => {
    pastRef.current = [];
    futureRef.current = [];
    bumpRevision();
  }, [bumpRevision]);

  return {
    canUndo: pastRef.current.length > 0,
    canRedo: futureRef.current.length > 0,
    undoCount: pastRef.current.length,
    redoCount: futureRef.current.length,
    push,
    undo,
    redo,
    clear,
  };
}
