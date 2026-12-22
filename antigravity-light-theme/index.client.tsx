import type { PluginClientContext } from "@getpaseo/plugin/client";

/**
 * 注册 Antigravity 桌面端浅色配色主题。
 */
export default function contribute(client: PluginClientContext) {
  const removeAntigravity = client.addTheme({
    id: "antigravity-light",
    name: "Antigravity Light",
    appearance: "light",
    colors: {
      background: "#FAF4E4",
      foreground: "#2D2A24",
      mutedForeground: "#736E63",
      foregroundExtraMuted: "#999386",
      raised: "#F4EFE2",
      control: "#EAE5D8",
      surface3: "#E2DDD0",
      surface4: "#D8D2C3",
      border: "#DDD7C9",
      sidebar: "#F0ECE0",
      sidebarHover: "#E8E3D5",
      sidebarSelected: "#E2DDD0",
      accent: "#C95632",
      ring: "#D67A5C",
    },
  });

  const removeChatGpt = client.addTheme({
    id: "chatgpt-light",
    name: "ChatGPT Light",
    appearance: "light",
    colors: {
      background: "#FDF6E3",
      foreground: "#5C6A72",
      mutedForeground: "#829181",
      foregroundExtraMuted: "#A6B0A0",
      raised: "#FEFBF0",
      control: "#F7F3E5",
      surface3: "#ECE8DA",
      surface4: "#E2DEC0",
      border: "#E8E3D3",
      sidebar: "#F7F3E8",
      sidebarHover: "#EFECE0",
      sidebarSelected: "#EAE7D8",
      accent: "#93B259",
      ring: "#93B259",
    },
  });

  return () => {
    removeAntigravity();
    removeChatGpt();
  };
}
