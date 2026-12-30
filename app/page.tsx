"use client";
import { useState, useEffect } from "react";
import dynamic from "next/dynamic";

import { TelemetrySourceProvider } from "./sources/SourceContext";

// Dynamic imports (No changes here)
const FlightMode = dynamic(() => import("./features/flight/FlightMode"), { ssr: false });
const CSVMode = dynamic(() => import("./features/analysis/CSVMode"), { ssr: false });
const MotorMode = dynamic(() => import("./features/motor/MotorMode"), { ssr: false });
const GPSMode = dynamic(() => import("./features/flight/GPSMode"), { ssr: false });

export default function Home() {
  const [isDark, setIsDark] = useState(false);
  const [currentView, setCurrentView] = useState("FLIGHT");

  // NEW: A counter to force re-renders
  const [resetKey, setResetKey] = useState(0);

  useEffect(() => {
    if (isDark) document.documentElement.classList.add("dark");
    else document.documentElement.classList.remove("dark");
  }, [isDark]);

  const toggleTheme = () => setIsDark(!isDark);

  // --- NEW TAB HANDLER ---
  const handleTabChange = (tab: string) => {
    if (tab === currentView) {
      // If clicking the ALREADY OPEN tab -> Increment key to force reset
      setResetKey(prev => prev + 1);
    } else {
      // If clicking a NEW tab -> Switch view and reset counter
      setCurrentView(tab);
      setResetKey(0);
    }
  };

  return (
    <TelemetrySourceProvider>
      <main className="h-screen w-screen bg-slate-50 dark:bg-black text-slate-900 dark:text-slate-100 flex flex-col overflow-hidden">

        {currentView === "HOME" && (
          <div className="flex flex-col items-center justify-center h-full gap-2">
            <h1 className="text-3xl font-bold tracking-tight">TMIT Ground Station</h1>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              thrustMIT Avionics Telemetry &amp; Flight Analysis
            </p>
            <button
              onClick={() => handleTabChange("FLIGHT")}
              className="mt-4 px-6 py-2 bg-blue-600 hover:bg-blue-700 rounded-lg text-white text-sm font-semibold transition-colors"
            >
              Enter Flight Console
            </button>
          </div>
        )}

        {/* Force clean unmount/remount when clicking the currently active tab */}

        {currentView === "FLIGHT" && (
          <FlightMode
            key={`FLIGHT-${resetKey}`}
            isDark={isDark}
            toggleTheme={toggleTheme}
            activeTab={currentView}
            onTabChange={handleTabChange}
          />
        )}

        {currentView === "ANALYZE" && (
          <CSVMode
            key={`ANALYZE-${resetKey}`}
            isDark={isDark}
            toggleTheme={toggleTheme}
            activeTab={currentView}
            onTabChange={handleTabChange}
          />
        )}

        {currentView === "MOTOR" && (
          <MotorMode
            key={`MOTOR-${resetKey}`}
            isDark={isDark}
            toggleTheme={toggleTheme}
            activeTab={currentView}
            onTabChange={handleTabChange}
          />
        )}

        {currentView === "GPS" && (
          <GPSMode
            key={`GPS-${resetKey}`}
            isDark={isDark}
            toggleTheme={toggleTheme}
            activeTab={currentView}
            onTabChange={handleTabChange}
          />
        )}
      </main>
    </TelemetrySourceProvider>
  );
}