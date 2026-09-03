import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR } from "./settings.js";

const PROJECTS_PATH = path.join(DATA_DIR, "projects.json");

async function readProjects() {
  try {
    const text = await fs.readFile(PROJECTS_PATH, "utf8");
    return Array.isArray(JSON.parse(text)) ? JSON.parse(text) : [];
  } catch {
    return [];
  }
}

async function writeProjects(projects) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(PROJECTS_PATH, JSON.stringify(projects, null, 2), "utf8");
}

export async function listProjects() {
  const projects = await readProjects();
  return projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function saveProject({ id, title, story, notes = "", segments, images }) {
  const projects = await readProjects();
  const now = new Date().toISOString();
  let project;
  if (id && projects.some((item) => item.id === id)) {
    project = projects.find((item) => item.id === id);
    project.title = title || project.title;
    project.story = story ?? project.story;
    project.notes = notes ?? project.notes;
    project.segments = Array.isArray(segments) ? segments : project.segments;
    project.images = Array.isArray(images) ? images : project.images;
    project.updatedAt = now;
  } else {
    project = {
      id: crypto.randomUUID(),
      title: title || "未命名剧本",
      story: story || "",
      notes: notes || "",
      segments: Array.isArray(segments) ? segments : [],
      images: Array.isArray(images) ? images : [],
      createdAt: now,
      updatedAt: now,
    };
    projects.push(project);
  }
  await writeProjects(projects);
  return project;
}

export async function getProject(id) {
  const projects = await readProjects();
  return projects.find((item) => item.id === id) || null;
}

export async function deleteProject(id) {
  const projects = await readProjects();
  const next = projects.filter((item) => item.id !== id);
  await writeProjects(next);
  return projects.length !== next.length;
}
