/**
 * Map pins layer (spec Section 5, layer 4).
 *
 * Each pin renders as a coloured badge with a label pill. Clicking routes by
 * link type: `scene` links navigate to the target scene, `entity` links open
 * the target entity, and unlinked pins open the GM info/edit popover.
 */

import type Konva from 'konva';
import { Circle, Group, Label, Layer, Tag, Text } from 'react-konva';
import type { MapPinDTO } from '@rpg-manager/shared';
import type { MapTool } from './MapStage';

/** Label pills hide once the stage is zoomed far out. */
const PIN_LABEL_MIN_SCALE = 0.3;

export interface PinLayerProps {
  pins: MapPinDTO[];
  isGm: boolean;
  tool?: MapTool;
  stageScale?: number;
  onOpenScene?(pin: MapPinDTO): void;
  onOpenEntity?(pin: MapPinDTO): void;
  /** GM info/edit popover for unlinked pins. */
  onSelectPin?(pin: MapPinDTO): void;
}

export function PinLayer({
  pins,
  isGm,
  tool = 'select',
  stageScale = 1,
  onOpenScene,
  onOpenEntity,
  onSelectPin,
}: PinLayerProps) {
  const interactive = tool === 'select' || tool === 'pin';
  const showLabels = stageScale >= PIN_LABEL_MIN_SCALE;

  function handleClick(
    pin: MapPinDTO,
    event: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
  ) {
    event.cancelBubble = true;

    if (pin.linkType === 'scene' && pin.targetSceneId && onOpenScene) {
      onOpenScene(pin);
      return;
    }
    if (pin.linkType === 'entity' && pin.targetEntityId && onOpenEntity) {
      onOpenEntity(pin);
      return;
    }
    onSelectPin?.(pin);
  }

  return (
    <Layer name="pins" listening={interactive}>
      {pins.map((pin) => (
        <Group
          key={pin.id}
          id={`pin-${pin.id}`}
          name="map-pin"
          x={pin.x}
          y={pin.y}
          onClick={interactive ? (event) => handleClick(pin, event) : undefined}
          onTap={interactive ? (event) => handleClick(pin, event) : undefined}
        >
          <Circle
            radius={9}
            fill="transparent"
            stroke={pin.color}
            strokeWidth={3}
            opacity={0.3}
            listening={false}
          />
          <Circle
            radius={7}
            fill={pin.color}
            stroke="#0b0d11"
            strokeWidth={2}
          />
          {showLabels ? (
            <Label x={10} y={-11} listening={false}>
              <Tag
                fill="#12161d"
                stroke="#262f3d"
                cornerRadius={2}
                pointerDirection="left"
                pointerWidth={7}
                pointerHeight={12}
              />
              <Text
                text={pin.label}
                fontSize={11}
                padding={4}
                fill="#e6edf6"
              />
            </Label>
          ) : null}
        </Group>
      ))}
    </Layer>
  );
}
