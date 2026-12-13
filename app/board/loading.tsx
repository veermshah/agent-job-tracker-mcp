import "./ui.css";
import styles from "./board.module.css";

export default function Loading() {
  return (
    <main className="content" aria-busy="true" aria-label="Loading">
      <div className={styles.skeleton} style={{ height: 64 }} />
      <div className={styles.skeleton} />
    </main>
  );
}
