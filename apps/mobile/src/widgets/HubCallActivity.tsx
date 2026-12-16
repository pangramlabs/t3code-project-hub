import { Button, HStack, Image, Text, VStack } from "@expo/ui/swift-ui";
import { buttonStyle, lineLimit, padding } from "@expo/ui/swift-ui/modifiers";
import { createLiveActivity, type LiveActivityLayout } from "expo-widgets";

import type { hubCallActivitySnapshot } from "./hubCallActivitySnapshot";

type HubCallProps = ReturnType<typeof hubCallActivitySnapshot>;

function HubCallActivity(props: HubCallProps): LiveActivityLayout {
  "widget";
  const icon = <Image systemName={props.muted ? "mic.slash.fill" : "phone.fill"} />;
  const status = (
    <HStack spacing={8}>
      {icon}
      <Text modifiers={[lineLimit(1)]}>{props.title}</Text>
      <Text>{props.status}</Text>
      {props.count > 0 ? (
        <Text>
          {props.waiting} {props.count}
        </Text>
      ) : null}
    </HStack>
  );
  const controls = (
    <HStack spacing={12}>
      <Button
        label={props.mute}
        target={props.muted ? "unmute" : "mute"}
        modifiers={[buttonStyle("bordered")]}
      />
      <Button label={props.skip} target="skip" modifiers={[buttonStyle("bordered")]} />
      <Button
        label={props.end}
        target="end"
        role="destructive"
        modifiers={[buttonStyle("borderedProminent")]}
      />
    </HStack>
  );
  return {
    banner: (
      <VStack spacing={10} modifiers={[padding({ all: 12 })]}>
        {status}
        {controls}
      </VStack>
    ),
    compactLeading: icon,
    compactTrailing: props.count ? <Text>{props.count}</Text> : <Image systemName="waveform" />,
    minimal: icon,
    expandedCenter: status,
    expandedBottom: controls,
  };
}
export default createLiveActivity<HubCallProps>("HubCallActivity", HubCallActivity);
