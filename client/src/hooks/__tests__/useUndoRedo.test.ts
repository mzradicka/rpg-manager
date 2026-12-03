import '@testing-library/jest-dom/vitest';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type {
  DrawingDTO,
  FogState,
  MapPinDTO,
  TokenDTO,
} from '@rpg-manager/shared';
import {
  useUndoRedo,
  type UndoableCommand,
} from '../useUndoRedo';

const ISO = '2026-01-01T00:00:00.000Z';
const SCENE_ID = 'scene-1';

function makeFog(overrides: Partial<FogState> = {}): FogState {
  return { enabled: true, defaultHidden: true, operations: [], ...overrides };
}

function makeToken(overrides: Partial<TokenDTO> = {}): TokenDTO {
  return {
    id: 'token-1',
    campaignId: 'campaign-1',
    sceneId: SCENE_ID,
    entityId: null,
    ownerUserId: null,
    name: 'Kaelen Vos',
    imageAssetId: null,
    x: 10,
    y: 20,
    sizeCells: 1,
    rotation: 0,
    color: '#38bdf8',
    showLabel: true,
    locked: false,
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    meta: {},
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function makeDrawing(overrides: Partial<DrawingDTO> = {}): DrawingDTO {
  return {
    id: 'drawing-1',
    campaignId: 'campaign-1',
    sceneId: SCENE_ID,
    createdByUserId: 'user-1',
    kind: 'rect',
    data: {
      x: 4,
      y: 8,
      width: 20,
      height: 30,
      stroke: '#f59e0b',
      strokeWidth: 2,
    },
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    createdAt: ISO,
    ...overrides,
  };
}

function makePin(overrides: Partial<MapPinDTO> = {}): MapPinDTO {
  return {
    id: 'pin-1',
    campaignId: 'campaign-1',
    sceneId: SCENE_ID,
    x: 100,
    y: 120,
    label: 'Ruined Gate',
    description: '',
    icon: 'pin',
    color: '#f59e0b',
    linkType: 'none',
    targetSceneId: null,
    targetEntityId: null,
    visibilityMode: 'all_players',
    visibleOnDisplay: true,
    createdAt: ISO,
    ...overrides,
  };
}

describe('useUndoRedo', () => {
  it('pushes commands, clears the redo branch and reports counts', () => {
    const { result } = renderHook(() => useUndoRedo());
    const first: UndoableCommand = {
      kind: 'fog',
      sceneId: SCENE_ID,
      prev: makeFog(),
      next: makeFog({ enabled: false }),
    };
    const second: UndoableCommand = {
      kind: 'token:move',
      sceneId: SCENE_ID,
      tokenId: 'token-1',
      prev: { x: 10, y: 20 },
      next: { x: 60, y: 70 },
    };

    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(false);

    act(() => result.current.push(first));
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(false);
    expect(result.current.undoCount).toBe(1);

    act(() => {
      expect(result.current.undo()).toBe(first);
    });
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(true);
    expect(result.current.redoCount).toBe(1);

    act(() => result.current.push(second));
    expect(result.current.redoCount).toBe(0);
    expect(result.current.canRedo).toBe(false);
    expect(result.current.undoCount).toBe(1);
  });

  it('respects maxEntries by dropping the oldest commands', () => {
    const { result } = renderHook(() =>
      useUndoRedo({ maxEntries: 3 }),
    );

    act(() => {
      for (let index = 0; index < 5; index += 1) {
        // Attach the ordinal through a unique operation so the retained
        // commands are distinguishable in the assertions below.
        const next = makeFog({
          operations: [
            {
              id: `op-${index}`,
              mode: 'reveal',
              shape: 'rect',
              x: index,
              y: index,
              width: 1,
              height: 1,
            },
          ],
        });
        result.current.push({
          kind: 'fog',
          sceneId: SCENE_ID,
          prev: makeFog(),
          next,
        });
      }
    });

    expect(result.current.undoCount).toBe(3);
    expect(result.current.canUndo).toBe(true);

    const undone: Array<UndoableCommand | undefined> = [];
    act(() => {
      undone.push(result.current.undo());
      undone.push(result.current.undo());
      undone.push(result.current.undo());
      undone.push(result.current.undo());
    });

    expect(undone).toHaveLength(4);
    expect(
      undone.slice(0, 3).map((command) =>
        command?.kind === 'fog'
          ? command.next.operations[0]?.id
          : undefined,
      ),
    ).toEqual(['op-4', 'op-3', 'op-2']);
    expect(undone[3]).toBeUndefined();
    expect(result.current.undoCount).toBe(0);
    expect(result.current.redoCount).toBe(3);
  });

  it('supports consecutive undo() and redo() calls in the same tick', () => {
    const { result } = renderHook(() => useUndoRedo());
    const commands: UndoableCommand[] = [
      {
        kind: 'fog',
        sceneId: SCENE_ID,
        prev: makeFog(),
        next: makeFog({ enabled: false }),
      },
      {
        kind: 'token:move',
        sceneId: SCENE_ID,
        tokenId: 'token-1',
        prev: { x: 10, y: 20 },
        next: { x: 30, y: 40 },
      },
      {
        kind: 'token:delete',
        sceneId: SCENE_ID,
        token: makeToken(),
      },
    ];

    act(() => commands.forEach((command) => result.current.push(command)));

    const undone: Array<UndoableCommand | undefined> = [];
    act(() => {
      undone.push(result.current.undo());
      undone.push(result.current.undo());
      undone.push(result.current.undo());
      undone.push(result.current.undo());
    });

    expect(undone).toEqual([commands[2], commands[1], commands[0], undefined]);
    expect(result.current.undoCount).toBe(0);
    expect(result.current.redoCount).toBe(3);
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(true);

    const redone: Array<UndoableCommand | undefined> = [];
    act(() => {
      redone.push(result.current.redo());
      redone.push(result.current.redo());
      redone.push(result.current.redo());
      redone.push(result.current.redo());
    });

    expect(redone).toEqual([commands[0], commands[1], commands[2], undefined]);
    expect(result.current.undoCount).toBe(3);
    expect(result.current.redoCount).toBe(0);
    expect(result.current.canUndo).toBe(true);
    expect(result.current.canRedo).toBe(false);
  });

  it('clears both stacks', () => {
    const { result } = renderHook(() => useUndoRedo());
    const command: UndoableCommand = {
      kind: 'fog',
      sceneId: SCENE_ID,
      prev: makeFog(),
      next: makeFog({ enabled: false }),
    };

    act(() => {
      result.current.push(command);
      result.current.push(command);
      result.current.undo();
    });
    expect(result.current.undoCount).toBe(1);
    expect(result.current.redoCount).toBe(1);

    act(() => result.current.clear());

    expect(result.current.undoCount).toBe(0);
    expect(result.current.redoCount).toBe(0);
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(false);
  });

  it('round-trips every command kind without mutating the payloads', () => {
    const commands: UndoableCommand[] = [
      {
        kind: 'fog',
        sceneId: SCENE_ID,
        prev: makeFog(),
        next: makeFog({ enabled: false }),
      },
      {
        kind: 'token:move',
        sceneId: SCENE_ID,
        tokenId: 'token-1',
        prev: { x: 10, y: 20 },
        next: { x: 60, y: 70 },
      },
      {
        kind: 'token:create',
        sceneId: SCENE_ID,
        token: { id: 'token-new', name: 'Orc Grunt', x: 30, y: 40 },
      },
      {
        kind: 'token:delete',
        sceneId: SCENE_ID,
        token: makeToken(),
      },
      {
        kind: 'drawing:add',
        sceneId: SCENE_ID,
        drawing: {
          id: 'drawing-new',
          kind: 'circle',
          data: {
            x: 1,
            y: 2,
            radius: 10,
            stroke: '#38bdf8',
            strokeWidth: 4,
          },
        },
      },
      {
        kind: 'drawing:delete',
        sceneId: SCENE_ID,
        drawing: makeDrawing(),
      },
      {
        kind: 'pin:create',
        sceneId: SCENE_ID,
        pin: { id: 'pin-new', x: 5, y: 6, label: 'Camp' },
      },
      {
        kind: 'pin:delete',
        sceneId: SCENE_ID,
        pin: makePin(),
      },
    ];

    const { result } = renderHook(() => useUndoRedo());
    act(() => commands.forEach((command) => result.current.push(command)));

    act(() => {
      for (let index = commands.length - 1; index >= 0; index -= 1) {
        expect(result.current.undo()).toBe(commands[index]);
      }
    });

    act(() => {
      for (let index = 0; index < commands.length; index += 1) {
        expect(result.current.redo()).toBe(commands[index]);
      }
    });

    expect(result.current.undoCount).toBe(commands.length);
    expect(result.current.redoCount).toBe(0);
  });
});
