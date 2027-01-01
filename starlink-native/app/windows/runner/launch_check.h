#ifndef RUNNER_LAUNCH_CHECK_H_
#define RUNNER_LAUNCH_CHECK_H_

// Explains in plain words why the app cannot run from where it is: inside a
// compressed file, or without the files that belong next to it. Returns whether
// it can run. Must come before anything that uses a library of the app.
bool CheckLaunch();

#endif  // RUNNER_LAUNCH_CHECK_H_
