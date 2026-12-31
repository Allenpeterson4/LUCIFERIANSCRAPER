import { useEffect, useRef } from "react";

interface NetvantagePreloaderProps {
  statusText?: string;
  fullScreen?: boolean;
  fadingOut?: boolean;
}

const orbitColors = ["#00D4FF", "#7B2FF7", "#FF7A00"];

function drawFourPointStar(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  opacity: number,
  color: string,
) {
  context.beginPath();
  context.moveTo(x, y - radius);
  context.lineTo(x + radius * 0.28, y - radius * 0.28);
  context.lineTo(x + radius, y);
  context.lineTo(x + radius * 0.28, y + radius * 0.28);
  context.lineTo(x, y + radius);
  context.lineTo(x - radius * 0.28, y + radius * 0.28);
  context.lineTo(x - radius, y);
  context.lineTo(x - radius * 0.28, y - radius * 0.28);
  context.closePath();
  context.fillStyle = `rgba(${color}, ${opacity})`;
  context.fill();
}

export function NetvantagePreloader({
  statusText,
  fullScreen = false,
  fadingOut = false,
}: NetvantagePreloaderProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = canvas?.parentElement;
    const context = canvas?.getContext("2d");
    if (!canvas || !container || !context) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frameId = 0;
    let width = 0;
    let height = 0;
    let pixelRatio = 1;
    let renderFrame: ((time: number) => void) | null = null;
    let stars: Array<{ x: number; y: number; phase: number; radius: number }> = [];
    const latitudes = 13;
    const longitudes = 48;

    const resize = () => {
      const bounds = container.getBoundingClientRect();
      width = Math.max(1, bounds.width);
      height = Math.max(1, bounds.height);
      pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.round(width * pixelRatio);
      canvas.height = Math.round(height * pixelRatio);
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      stars = Array.from({ length: Math.min(64, Math.round((width * height) / 16000)) }, () => ({
        x: Math.random() * width,
        y: Math.random() * height,
        phase: Math.random() * Math.PI * 2,
        radius: 0.7 + Math.random() * 1.2,
      }));
      if (reducedMotion && renderFrame) frameId = window.requestAnimationFrame(renderFrame);
    };

    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();

    const render = (time: number) => {
      context.clearRect(0, 0, width, height);
      const isDark = document.documentElement.classList.contains("theme-black");
      const starColor = isDark ? "255,255,255" : "24,38,61";
      const globeSize = Math.min(
        window.innerWidth >= 640 ? window.innerWidth * 0.82 : window.innerWidth * 0.76,
        window.innerWidth >= 640 ? 190 : 155,
      );
      const radius = globeSize * 0.405;
      const centerX = width / 2;
      const centerY = height / 2;
      const rotation = reducedMotion ? 0.55 : time * 0.00018;
      const tilt = -0.36;

      for (const star of stars) {
        const opacity = reducedMotion ? 0.42 : 0.15 + (Math.sin(time * 0.002 + star.phase) + 1) * 0.25;
        drawFourPointStar(context, star.x, star.y, star.radius, opacity, starColor);
      }

      const points: Array<Array<{ x: number; y: number; z: number; color: string }>> = [];
      for (let row = 0; row < latitudes; row += 1) {
        const latitude = ((row / (latitudes - 1)) - 0.5) * Math.PI * 0.88;
        const rowPoints = [];
        for (let column = 0; column < longitudes; column += 1) {
          const longitude = (column / longitudes) * Math.PI * 2 + rotation;
          const rawX = Math.cos(latitude) * Math.cos(longitude);
          const rawY = Math.sin(latitude);
          const rawZ = Math.cos(latitude) * Math.sin(longitude);
          const y = rawY * Math.cos(tilt) - rawZ * Math.sin(tilt);
          const z = rawY * Math.sin(tilt) + rawZ * Math.cos(tilt);
          const hue = (column / longitudes + time * 0.000035) % 1;
          const color = hue < 0.5
            ? orbitColors[hue < 0.25 ? 0 : 1]
            : orbitColors[hue < 0.75 ? 1 : 2];
          rowPoints.push({ x: centerX + rawX * radius, y: centerY + y * radius, z, color });
        }
        points.push(rowPoints);
      }

      context.lineWidth = 0.55;
      for (let row = 0; row < latitudes; row += 1) {
        for (let column = 0; column < longitudes; column += 1) {
          const point = points[row][column];
          const nextLongitude = points[row][(column + 1) % longitudes];
          if ((point.z + nextLongitude.z) / 2 > -0.22) {
            context.beginPath();
            context.moveTo(point.x, point.y);
            context.lineTo(nextLongitude.x, nextLongitude.y);
            context.strokeStyle = `${point.color}35`;
            context.stroke();
          }
          if (row < latitudes - 1) {
            const nextLatitude = points[row + 1][column];
            if ((point.z + nextLatitude.z) / 2 > -0.22) {
              context.beginPath();
              context.moveTo(point.x, point.y);
              context.lineTo(nextLatitude.x, nextLatitude.y);
              context.strokeStyle = `${point.color}30`;
              context.stroke();
            }
          }
        }
      }

      for (const row of points) {
        for (const point of row) {
          const depth = Math.max(0.12, (point.z + 1) / 2);
          context.beginPath();
          context.arc(point.x, point.y, 0.45 + depth * 0.75, 0, Math.PI * 2);
          context.fillStyle = `${point.color}${Math.round(45 + depth * 180).toString(16).padStart(2, "0")}`;
          context.fill();
        }
      }

      const orbitPhase = reducedMotion ? 0.45 : time * 0.00032;
      for (let index = 0; index < orbitColors.length; index += 1) {
        const orbit = orbitPhase + index * 2.1;
        const orbitTilt = [-0.8, 0.68, 1.08][index];
        const orbitRotation = [0.42, -0.58, 0.92][index];
        const orbitRadius = radius * 1.16;
        context.beginPath();
        for (let step = 0; step <= 100; step += 1) {
          const angle = -0.35 + (step / 100) * Math.PI * 1.75;
          const x = Math.cos(angle + orbit) * orbitRadius;
          const baseY = Math.sin(angle + orbit) * orbitRadius;
          const tiltedY = baseY * Math.cos(orbitTilt);
          const z = baseY * Math.sin(orbitTilt);
          const rotatedX = x * Math.cos(orbitRotation) - z * Math.sin(orbitRotation);
          const rotatedZ = x * Math.sin(orbitRotation) + z * Math.cos(orbitRotation);
          const projectedX = centerX + rotatedX;
          const projectedY = centerY + tiltedY + rotatedZ * 0.22;
          if (step === 0) context.moveTo(projectedX, projectedY);
          else context.lineTo(projectedX, projectedY);
        }
        context.strokeStyle = orbitColors[index];
        context.globalAlpha = 0.72;
        context.lineWidth = index === 1 ? 1.35 : 1.05;
        context.shadowBlur = 8;
        context.shadowColor = orbitColors[index];
        context.stroke();
        context.globalAlpha = 1;
        context.shadowBlur = 0;

        const nodeAngle = orbit + 2.2;
        const pulse = reducedMotion ? 0 : (Math.sin(time * 0.006 + index) + 1) * 0.7;
        const nodeX = centerX + Math.cos(nodeAngle) * orbitRadius * Math.cos(orbitRotation);
        const nodeY = centerY + Math.sin(nodeAngle) * orbitRadius * Math.cos(orbitTilt);
        context.beginPath();
        context.arc(nodeX, nodeY, 1.8 + pulse, 0, Math.PI * 2);
        context.fillStyle = orbitColors[index];
        context.shadowBlur = 10;
        context.shadowColor = orbitColors[index];
        context.fill();
        context.shadowBlur = 0;
      }

      if (!reducedMotion) frameId = window.requestAnimationFrame(render);
    };

    renderFrame = render;
    frameId = window.requestAnimationFrame(render);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frameId);
    };
  }, []);

  return (
    <div
      className={`netvantage-preloader ${fullScreen ? "netvantage-preloader-fullscreen" : "netvantage-preloader-inline"} ${fadingOut ? "is-fading-out" : ""}`}
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label={statusText ?? "Netvantage workspace is loading"}
    >
      <canvas ref={canvasRef} className="netvantage-preloader-canvas" aria-hidden="true" />
      <div className="netvantage-preloader-wordmark" aria-hidden="true">
        <div className="netvantage-preloader-name">Netvantage</div>
        <div className="netvantage-preloader-workspace"><span>WORKSPACE</span></div>
      </div>
      {statusText && <p className="netvantage-preloader-status">{statusText}</p>}
    </div>
  );
}
