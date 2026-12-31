import { NetvantagePreloader } from "@/components/NetvantagePreloader";

interface LoadingScreenProps {
  message: string;
  fadingOut?: boolean;
}

export function LoadingScreen({ message, fadingOut = false }: LoadingScreenProps) {
  return <NetvantagePreloader fullScreen statusText={message} fadingOut={fadingOut} />;
}
